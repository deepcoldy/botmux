import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, renameSync, statSync, utimesSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import {
  createAntigravityAdapter,
  extractAntigravityErrorComposerKey,
  hasAntigravitySideQuestionComposer,
  isAntigravityEmptyComposerScreen,
  isAntigravityIdleComposerScreen,
  isAntigravityInterruptedScreen,
  isAntigravityProactiveFeedbackScreen,
  isAntigravityReadyComposerScreen,
} from '../src/adapters/cli/antigravity.js';

// Tail captured from a live agy 1.2.13 pane after /close + resume: the turn
// was killed mid tool call (Bash git status → "Interrupted"), the TUI is parked
// at an empty composer carrying the permission-mode placeholder, and queued
// botmux input had been stranded for minutes because the transcript tail
// (USER_INPUT + PLANNER_RESPONSE w/ tool_calls, no completion record) read as
// permanently busy.
const RESUMED_IDLE_SCREEN = [
  '▀▀▀▀▀▀▀▀      Gemini 3.8 Flash (High)',
  '────────────────────────',
  '> <session_id>5d4521c3-9daa-4e8e-8bd9-b7349f205505</session_id>',
  '  <user_message>',
  '  do the thing',
  '  </user_message>',
  '▸ Thought for 5s, 446 tokens',
  '● Bash(git status) (ctrl+o to expand)',
  '  ⎿  Interrupted · What should Antigravity CLI do instead?',
  '────────────────────────────────────────────────────────────────────────',
  '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
  '────────────────────────────────────────────────────────────────────────',
  '? for shortcuts                                          accept-edits · Gemini 3.8 Flash · high',
  '',
].join('\n');

// Same conversation once the interruption notice has scrolled away: no
// "Interrupted" row, still an empty composer at the ready footer.
const PLAIN_IDLE_SCREEN = [
  '▸ Thought for 5s, 446 tokens',
  '● Bash(git status) (ctrl+o to expand)',
  '────────────────────────────────────────────────────────────────────────',
  '>',
  '────────────────────────────────────────────────────────────────────────',
  '? for shortcuts                                          accept-edits · Gemini 3.8 Flash · high',
  '',
].join('\n');

const NATIVE_ERROR_SCREEN = [
  '⚠ Request failed. Please try again.',
  'Error ID: native-error-fixture',
  '────────────────────────',
  '>',
  '────────────────────────',
  '',
].join('\n');

const QUOTA_ERROR_SCREEN = NATIVE_ERROR_SCREEN.replace(
  'Request failed. Please try again.',
  'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 124h24m15s.',
);

describe('Antigravity idle-composer viewport classifier', () => {
  it.each([
    '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
    '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
    '> Plan mode: research & plan only (shift+tab to cycle)',
    '> Best-of-N mode: fork into parallel arms and pick a winner (shift+tab to cycle)',
  ])('recognizes a native error at the %s composer', composer => {
    const screen = NATIVE_ERROR_SCREEN.replace('\n>\n', `\n${composer}\n`);
    expect(isAntigravityIdleComposerScreen(screen)).toBe(true);
    expect(createAntigravityAdapter().readyPattern!.test(screen)).toBe(true);
  });

  it.each([
    '> explain this shortcut (shift+tab to cycle)',
    '> A u t o mode: edits & safe commands auto-approved (shift+tab to cycle)',
    '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle) continue',
    '> explain this shortcut\n(shift+tab to cycle)',
  ])('rejects a shortcut-shaped draft: %s', draft => {
    expect(isAntigravityIdleComposerScreen(`output\n────\n${draft}\n────\n? for shortcuts`)).toBe(false);
    expect(isAntigravityIdleComposerScreen(NATIVE_ERROR_SCREEN.replace('\n>\n', `\n${draft}\n`))).toBe(false);
  });

  it.each([
    '> Auto mode: edits & safe commands\nauto-approved (shift+tab to cycle)',
    '> Accept-edits mode: file edits auto-app\nroved (shift+tab to cycle)',
    '> Plan mode: research & plan only\n(shift+tab to cycle)',
    '> Best-of-N mode: fork into parallel arms\nand pick a winner (shift+tab to cycle)',
  ])('recognizes a wrapped empty placeholder: %s', composer => {
    const ready = `output\n────\n${composer}\n────\n? for shortcuts`;
    expect(isAntigravityIdleComposerScreen(ready)).toBe(true);
    expect(isAntigravityIdleComposerScreen(ready.replace('output\n────\n', ''))).toBe(true);
    expect(isAntigravityIdleComposerScreen(ready.replace(/\n/g, '\r\n'))).toBe(true);
    expect(isAntigravityIdleComposerScreen(NATIVE_ERROR_SCREEN.replace('\n>\n', `\n${composer}\n`))).toBe(true);
  });

  it('accepts native error layouts in ANSI-colored CRLF captures', () => {
    const screen = NATIVE_ERROR_SCREEN.split('\n').map(line => `\x1b[31m${line}\x1b[0m`).join('\r\n');
    expect(isAntigravityIdleComposerScreen(screen)).toBe(true);
  });

  it('retains native quota provenance only for the latest actual quota error composer', () => {
    expect(extractAntigravityErrorComposerKey(QUOTA_ERROR_SCREEN)).toBe('composer:native-error-fixture');
    expect(extractAntigravityErrorComposerKey(QUOTA_ERROR_SCREEN + 'esc to cancel')).toBeUndefined();
    expect(extractAntigravityErrorComposerKey(QUOTA_ERROR_SCREEN + NATIVE_ERROR_SCREEN)).toBeUndefined();
    expect(extractAntigravityErrorComposerKey(QUOTA_ERROR_SCREEN.replace('⚠ Individual', '  ⚠ Individual'))).toBeUndefined();
  });
  it.each([NATIVE_ERROR_SCREEN, QUOTA_ERROR_SCREEN])('recognizes a native error parked at the footerless composer', screen => {
    expect(isAntigravityIdleComposerScreen(screen)).toBe(true);
    expect(createAntigravityAdapter().readyPattern!.test(screen)).toBe(true);
  });

  it.each([
    NATIVE_ERROR_SCREEN.replace('\n>\n', '\n> drafted request\n'),
    NATIVE_ERROR_SCREEN + 'esc to cancel · running task',
    NATIVE_ERROR_SCREEN + '● Bash(next command)',
    NATIVE_ERROR_SCREEN.replace('Error ID: native-error-fixture\n', ''),
  ])('does not infer idle from an incomplete, drafted or still-running error screen (%#)', screen => {
    expect(isAntigravityIdleComposerScreen(screen)).toBe(false);
  });

  it('keeps the live-command layout working while the empty input box is visible', () => {
    const screen = '● Bash(sleep 30)\n⣻ Running command...\n────────\n>\n────────\n● command running\n────────\nesc to cancel · 1 task(s)';
    expect(isAntigravityIdleComposerScreen(screen)).toBe(false);
  });
  it('accepts a bare empty composer at the ready footer', () => {
    expect(isAntigravityIdleComposerScreen(PLAIN_IDLE_SCREEN)).toBe(true);
  });

  it('accepts the production-shaped resumed-killed-turn screen (mode placeholder composer)', () => {
    expect(isAntigravityIdleComposerScreen(RESUMED_IDLE_SCREEN)).toBe(true);
  });

  it('accepts SGR-colored, CRLF-normalized tmux captures', () => {
    const colored = RESUMED_IDLE_SCREEN
      .split('\n')
      .map(line => `\x1b[38;2;99;102;241m${line}\x1b[0m`)
      .join('\r\n');
    expect(isAntigravityIdleComposerScreen(colored)).toBe(true);
  });

  it('rejects while a generation is running (esc to cancel marker present)', () => {
    expect(isAntigravityIdleComposerScreen(
      RESUMED_IDLE_SCREEN.replace('Accept-edits mode', 'esc to cancel'),
    )).toBe(false);
  });

  it.each([
    RESUMED_IDLE_SCREEN.replace('? for shortcuts', 'Allow this command?'),
    RESUMED_IDLE_SCREEN.replace(
      /\n> Accept-edits[^\n]*\n/,
      '\n> <user_message>drafted next instruction\n',
    ),
    RESUMED_IDLE_SCREEN + 'new output after footer',
    '',
  ])('rejects missing footer, a drafted composer or trailing output (%#)', screen => {
    expect(isAntigravityIdleComposerScreen(screen)).toBe(false);
  });

  it('recognizes idle and interrupted screens even when a background status strip sits between composer and footer', () => {
    const idleWithSubagentStrip = [
      '▸ Thought for 5s, 446 tokens',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────',
      '● Agent(research: Reviewer) · Gemini 4 Neon  Auditing ... · 12s',
      '────────────────────────────────────────────────────────────────────────',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh · 1 subagent(s)',
      '',
    ].join('\n');
    expect(isAntigravityIdleComposerScreen(idleWithSubagentStrip)).toBe(true);
    // Stripped rawSnapshot (box-drawing separators collapsed to blank lines)
    expect(isAntigravityIdleComposerScreen(idleWithSubagentStrip.replace(/─+/g, ''))).toBe(true);

    const interruptedWithDaemonStrip = [
      '● Bash(git status) (ctrl+o to expand)',
      '  ⎿  Interrupted · What should Antigravity CLI do instead?',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────',
      '● npm run dev',
      '────────────────────────────────────────────────────────────────────────',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh · 1 task(s) · /tasks',
      '',
    ].join('\n');
    expect(isAntigravityInterruptedScreen(interruptedWithDaemonStrip)).toBe(true);
    expect(isAntigravityInterruptedScreen(interruptedWithDaemonStrip.replace(/─+/g, ''))).toBe(true);

    // Must not mistake an Interrupted notice with a drafted composer or active `esc to cancel` as interrupted-ready.
    expect(isAntigravityInterruptedScreen(interruptedWithDaemonStrip.replace('\n>\n', '\n> drafted follow-up\n'))).toBe(false);
    expect(isAntigravityInterruptedScreen(interruptedWithDaemonStrip.replace('? for shortcuts', 'esc to cancel'))).toBe(false);
  });

  it('recognizes idle, ready, interrupted, empty, side-question, error and survey screens with ctx-indicator dividers', () => {
    const idleWithCtx = [
      '▸ Thought for 5s, 446 tokens',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────── ctx 27% ──',
      '? for shortcuts                                          auto · Gemini Neon · high',
      '',
    ].join('\n');
    expect(isAntigravityIdleComposerScreen(idleWithCtx)).toBe(true);
    expect(isAntigravityReadyComposerScreen(idleWithCtx)).toBe(true);
    expect(isAntigravityEmptyComposerScreen(idleWithCtx)).toBe(true);
    expect(isAntigravityIdleComposerScreen(idleWithCtx.replace('ctx 27%', 'ctx 420k/1M'))).toBe(true);
    // Stripped rawSnapshot form where box-drawing rules collapse to spaces.
    expect(isAntigravityIdleComposerScreen(idleWithCtx.replace(/─+/g, ''))).toBe(true);

    const busyWithCtx = idleWithCtx.replace('? for shortcuts', 'esc to cancel');
    expect(hasAntigravitySideQuestionComposer(busyWithCtx)).toBe(true);
    expect(isAntigravityEmptyComposerScreen(busyWithCtx)).toBe(true);
    expect(isAntigravityIdleComposerScreen(busyWithCtx)).toBe(false);

    const interruptedWithCtxAndStrip = [
      '● Bash(git status) (ctrl+o to expand)',
      '  ⎿  Interrupted · What should Antigravity CLI do instead?',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────── ctx 42% ──',
      '● npm run dev',
      '────────────────────────────────────────────────────────────────────────',
      '? for shortcuts   auto · Gemini Neon · high · 1 task(s) · /tasks',
      '',
    ].join('\n');
    expect(isAntigravityInterruptedScreen(interruptedWithCtxAndStrip)).toBe(true);
    // rawSnapshot collapses the ctx divider to a bare `ctx 42%` row directly above
    // the `●` strip. That text is identical to a ctx draft followed by a `●`
    // draft bullet, so the release decision stays fail-closed in the lossy raw
    // form; the preserved (box-intact) layout above is the authoritative path.
    expect(isAntigravityInterruptedScreen(interruptedWithCtxAndStrip.replace(/─+/g, ''))).toBe(false);

    const quotaWithCtx = QUOTA_ERROR_SCREEN.replace(
      '\n>\n────────────────────────\n',
      '\n>\n──────────────── ctx 27% ──\n',
    );
    expect(isAntigravityIdleComposerScreen(quotaWithCtx)).toBe(true);
    expect(extractAntigravityErrorComposerKey(quotaWithCtx)).toBe('composer:native-error-fixture');

    const surveyWithCtx = [
      "How's the CLI experience so far? Help us improve:",
      '[1] Great  [2] Good  [3] Bad  [0] Dismiss',
      '────────────────────────────────────────────────────────────── ctx 27% ──',
      '? for shortcuts                                          auto · Gemini Neon · high',
    ].join('\n');
    expect(isAntigravityProactiveFeedbackScreen(surveyWithCtx)).toBe(true);
  });

  it('does not treat prose mentioning "esc to cancel" as a busy footer in ready-composer checks', () => {
    const idleQuotingEsc = [
      'Check whether the footer shows ? for shortcuts instead of esc to cancel.',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────── ctx 27% ──',
      '? for shortcuts                                          auto · Gemini Neon · high',
      '',
    ].join('\n');
    expect(isAntigravityReadyComposerScreen(idleQuotingEsc)).toBe(true);
    expect(createAntigravityAdapter().busyPattern!.test(idleQuotingEsc)).toBe(false);
  });

  // Mirror src/utils/terminal-renderer.ts cleanBoxDrawing(): box runs become a
  // single collapsed space and trailing spaces are trimmed (leading space from
  // the left rule run survives). This is the input rawSnapshot() feeds the
  // classifiers on the PTY fallback path.
  const toRawSnapshot = (screen: string): string => screen
    .split('\n')
    .map(line => line.replace(/[─━│┌┐└┘├┤┬┴┼╭╮╯╰]/g, ' ').replace(/  +/g, ' ').trimEnd())
    .join('\n');

  it('keeps ctx-shaped draft lines non-empty across rawSnapshot, divider and strip layouts', () => {
    const topRule = '────────────────────────────────────────────────────────────────────────';
    const plainBottom = '────────────────────────────────────────────────────────────────────────';
    const ctxBottom = '────────────────────────────────────────────────────────────── ctx 27% ──';
    const readyFooter = '? for shortcuts                                          auto · Gemini Neon · high';
    const busyFooter = 'esc to cancel · 1 task(s) · /tasks      auto · Gemini Neon';

    for (const draftLine of ['ctx 27%', 'ctx 420k/1M']) {
      for (const bottomRule of [plainBottom, ctxBottom]) {
        // Direct composer: draft line sits above the single bottom rule.
        const draftReady = [topRule, '>', draftLine, bottomRule, readyFooter, ''].join('\n');
        for (const screen of [draftReady, toRawSnapshot(draftReady)]) {
          expect(isAntigravityEmptyComposerScreen(screen)).toBe(false);
          expect(isAntigravityReadyComposerScreen(screen)).toBe(false);
          expect(isAntigravityIdleComposerScreen(screen)).toBe(false);
          expect(hasAntigravitySideQuestionComposer(screen)).toBe(false);
        }
        // Busy footer still normalizes to the empty-composer check.
        const draftBusy = [topRule, '>', draftLine, bottomRule, busyFooter].join('\n');
        expect(isAntigravityEmptyComposerScreen(draftBusy)).toBe(false);
        expect(isAntigravityEmptyComposerScreen(toRawSnapshot(draftBusy))).toBe(false);

        // Status-strip layout: composer rule, bounded ● strip, strip rule, footer.
        const draftStrip = [topRule, '>', draftLine, bottomRule, '● npm run dev', plainBottom, readyFooter, ''].join('\n');
        for (const screen of [draftStrip, toRawSnapshot(draftStrip)]) {
          expect(isAntigravityEmptyComposerScreen(screen)).toBe(false);
          expect(isAntigravityIdleComposerScreen(screen)).toBe(false);
        }
      }
    }

    // Positive controls: a genuinely EMPTY composer must still read empty after
    // raw stripping, in both direct and strip layouts and both footer states.
    for (const bottomRule of [plainBottom, ctxBottom]) {
      const emptyReady = [topRule, '>', bottomRule, readyFooter, ''].join('\n');
      expect(isAntigravityEmptyComposerScreen(emptyReady)).toBe(true);
      expect(isAntigravityEmptyComposerScreen(toRawSnapshot(emptyReady))).toBe(true);

      const emptyBusy = [topRule, '>', bottomRule, busyFooter].join('\n');
      expect(isAntigravityEmptyComposerScreen(emptyBusy)).toBe(true);
      expect(isAntigravityEmptyComposerScreen(toRawSnapshot(emptyBusy))).toBe(true);

      const emptyStrip = [topRule, '>', bottomRule, '● npm run dev', plainBottom, readyFooter, ''].join('\n');
      expect(isAntigravityEmptyComposerScreen(emptyStrip)).toBe(true);
      // Raw: a PLAIN slot-2 rule collapses to a blank (safe). A CTX slot-2
      // collapses to a bare ctx directly above the `●` strip, which collides
      // with a ctx draft + `●` draft and stays fail-closed.
      const slot2IsCtx = bottomRule === ctxBottom;
      expect(isAntigravityEmptyComposerScreen(toRawSnapshot(emptyStrip))).toBe(!slot2IsCtx);
      expect(isAntigravityIdleComposerScreen(toRawSnapshot(emptyStrip))).toBe(!slot2IsCtx);
    }
  });

  it('handles the rawSnapshot native error composer with fail-closed ctx ambiguity', () => {
    const banner = 'Individual quota reached. Please upgrade your subscription. Resets in 124h24m15s.';
    const errorHead = ['⚠ ' + banner, 'Error ID: native-error-fixture', '────────────────────────'];

    // Plain bottom rule strips to a blank tail: unambiguous empty composer.
    const rawPlainError = toRawSnapshot([...errorHead, '>', '────────────────────────', ''].join('\n'));
    expect(isAntigravityEmptyComposerScreen(rawPlainError)).toBe(true);
    expect(isAntigravityIdleComposerScreen(rawPlainError)).toBe(true);
    expect(extractAntigravityErrorComposerKey(rawPlainError)).toBe('composer:native-error-fixture');

    // Bare `>` + one bare-ctx tail is irreducible: it is identical raw text to
    // an indented ctx draft followed by a plain rule. Fail closed (do not release).
    const rawCtxRuleBarePrompt = toRawSnapshot([...errorHead, '>', '──────────────── ctx 27% ──', ''].join('\n'));
    expect(isAntigravityEmptyComposerScreen(rawCtxRuleBarePrompt)).toBe(false);
    expect(isAntigravityIdleComposerScreen(rawCtxRuleBarePrompt)).toBe(false);
    expect(extractAntigravityErrorComposerKey(rawCtxRuleBarePrompt)).toBeUndefined();

    // An indented / tab-indented ctx draft + plain rule must not read as empty.
    for (const draft of [' ctx 27%', '\tctx 27%']) {
      const indentedDraft = toRawSnapshot([...errorHead, '>', draft, '────────────────────────', ''].join('\n'));
      expect(isAntigravityEmptyComposerScreen(indentedDraft)).toBe(false);
      expect(extractAntigravityErrorComposerKey(indentedDraft)).toBeUndefined();
    }

    // Two tail rows (ctx draft + ctx rule) stay rejected.
    const draftWithRule = toRawSnapshot([...errorHead, '>', 'ctx 27%', '──────────────── ctx 27% ──', ''].join('\n'));
    expect(isAntigravityEmptyComposerScreen(draftWithRule)).toBe(false);
    expect(extractAntigravityErrorComposerKey(draftWithRule)).toBeUndefined();

    // The four native mode placeholders are deterministic empty-composer evidence,
    // so a raw ctx bottom rule after a placeholder is accepted (P2-3).
    const placeholders = [
      '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
      '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
      '> Plan mode: research & plan only (shift+tab to cycle)',
      '> Best-of-N mode: fork into parallel arms and pick a winner (shift+tab to cycle)',
    ];
    for (const placeholder of placeholders) {
      const rawPlaceholderCtx = toRawSnapshot([...errorHead, placeholder, '──────────────── ctx 27% ──', ''].join('\n'));
      expect(isAntigravityEmptyComposerScreen(rawPlaceholderCtx)).toBe(true);
      expect(isAntigravityIdleComposerScreen(rawPlaceholderCtx)).toBe(true);
      expect(extractAntigravityErrorComposerKey(rawPlaceholderCtx)).toBe('composer:native-error-fixture');
    }
  });

  it('does not let a newer bare ctx line hide the interruption notice from the top-rule skip', () => {
    const rule = '────────────────────────';
    const screen = [
      '  ⎿  Interrupted · What should Antigravity CLI do instead?',
      'ctx 27%',
      rule,
      '>',
      rule,
      '? for shortcuts   auto · Gemini Neon · high',
      '',
    ].join('\n');
    // The ctx line is newer output between the notice and the top rule, so the
    // notice is no longer adjacent to the composer and must not release input.
    expect(isAntigravityInterruptedScreen(screen)).toBe(false);
    expect(isAntigravityInterruptedScreen(toRawSnapshot(screen))).toBe(false);
    // Control: ordinary newer text behaves the same.
    expect(isAntigravityInterruptedScreen(screen.replace('ctx 27%', 'newer response'))).toBe(false);
  });

  it('does not read a quoted survey plus a ctx draft as the live survey widget', () => {
    const topRule = '────────────────────────────────────────────────────────────────────────';
    const bottomRule = '────────────────────────────────────────────────────────────────────────';
    const ctxBottom = '────────────────────────────────────────────────────────────── ctx 27% ──';
    const footer = '? for shortcuts                                          auto · Gemini Neon · high';
    const header = "How's the CLI experience so far? Help us improve:";
    const options = '[1] Great  [2] Good  [3] Bad  [0] Dismiss';

    // Survey text quoted in scrollback, then a real composer holding a ctx draft.
    for (const bottom of [bottomRule, ctxBottom]) {
      const quotedDraft = [header, options, topRule, '>', 'ctx 27%', bottom, footer, ''].join('\n');
      expect(isAntigravityProactiveFeedbackScreen(quotedDraft)).toBe(false);
      expect(isAntigravityProactiveFeedbackScreen(toRawSnapshot(quotedDraft))).toBe(false);
    }
    // A newer ctx line between the options and the bottom rule is content too.
    const optionsThenCtx = [header, options, 'ctx 27%', bottomRule, footer, ''].join('\n');
    expect(isAntigravityProactiveFeedbackScreen(optionsThenCtx)).toBe(false);
    expect(isAntigravityProactiveFeedbackScreen(toRawSnapshot(optionsThenCtx))).toBe(false);

    // Positive control: the real widget (options directly over the ctx/plain
    // bottom rule) still matches, including after rawSnapshot stripping.
    for (const bottom of [bottomRule, ctxBottom]) {
      const live = [header, options, bottom, footer, ''].join('\n');
      expect(isAntigravityProactiveFeedbackScreen(live)).toBe(true);
      expect(isAntigravityProactiveFeedbackScreen(toRawSnapshot(live))).toBe(true);
    }

    // With a background status strip there are TWO rule slots: the strip↔footer
    // rule and the composer/survey↔strip rule (the ctx indicator lives in the
    // latter). Preserved always recognizes the live widget. In rawSnapshot a
    // PLAIN slot-2 collapses to a blank (safe), while a CTX slot-2 survives as
    // a bare ctx directly above the `●` strip and is ambiguous with a ctx draft
    // + `●` draft, so it stays fail-closed.
    const stripRow = '● npm run dev';
    for (const slot2 of [bottomRule, ctxBottom]) {
      for (const withComposer of [false, true]) {
        const rows = [header, options];
        if (withComposer) rows.push('>');
        rows.push(slot2, stripRow, bottomRule, footer, '');
        const liveStrip = rows.join('\n');
        expect(isAntigravityProactiveFeedbackScreen(liveStrip)).toBe(true);
        expect(isAntigravityProactiveFeedbackScreen(toRawSnapshot(liveStrip))).toBe(slot2 !== ctxBottom);
      }
    }
    // Quoted survey + a ctx DRAFT above the strip must still be rejected even
    // though the slot-2 divider is structurally consumed.
    const quotedDraftStrip = [
      'quoted survey:', header, options, '>', 'ctx 27%', ctxBottom, stripRow, bottomRule, footer, '',
    ].join('\n');
    expect(isAntigravityProactiveFeedbackScreen(quotedDraftStrip)).toBe(false);
    expect(isAntigravityProactiveFeedbackScreen(toRawSnapshot(quotedDraftStrip))).toBe(false);
  });

  it('recognizes wrapped native placeholders in a rawSnapshot ctx error page', () => {
    const banner = '⚠ Individual quota reached. Resets in 124h24m15s.';
    const rule = '────────────────────────';
    const ctx = '──────────────── ctx 27% ──';
    const wrapped = [
      ['> Auto mode: edits & safe commands', 'auto-approved (shift+tab to cycle)'],
      ['> Accept-edits mode: file edits auto-approved', '(shift+tab to cycle)'],
      ['> Plan mode: research & plan only', '(shift+tab to cycle)'],
      ['> Best-of-N mode: fork into parallel arms', 'and pick a winner (shift+tab to cycle)'],
    ];
    for (const [line1, line2] of wrapped) {
      const raw = toRawSnapshot([banner, 'Error ID: native-error-fixture', rule, line1, line2, ctx, ''].join('\n'));
      expect(isAntigravityEmptyComposerScreen(raw)).toBe(true);
      expect(isAntigravityIdleComposerScreen(raw)).toBe(true);
      expect(extractAntigravityErrorComposerKey(raw)).toBe('composer:native-error-fixture');
    }
  });
});

describe('Antigravity adapter isSessionBusy screen reconciliation', () => {
  let tmpHome: string;
  let previousHome: string | undefined;
  const cliSessionId = 'a164f906-bf70-4b02-92c8-28f4dc8d7306';

  function resume(reattach = false) {
    const adapter = createAntigravityAdapter();
    adapter.buildArgs({ sessionId: 'test-resume', resume: true, resumeSessionId: cliSessionId, reattach });
    return adapter;
  }

  function transcriptPath(name = 'transcript.jsonl') {
    return join(tmpHome, '.gemini', 'antigravity-cli', 'brain', cliSessionId, '.system_generated', 'logs', name);
  }

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'bmx-agy-home-'));
    previousHome = process.env.HOME;
    process.env.HOME = tmpHome;
    const dir = join(tmpHome, '.gemini', 'antigravity-cli', 'brain', cliSessionId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    // Exactly the production wedge: dangling user prompt followed by a planner
    // tool call that never got a completion record (turn killed mid-flight).
    writeFileSync(join(dir, 'transcript.jsonl'), [
      JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'do work' }),
      JSON.stringify({
        source: 'MODEL',
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"git status"' } }],
      }),
    ].join('\n') + '\n');
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    try { rmSync(tmpHome, { recursive: true, force: true }); } catch {}
  });

  it('stays busy without an authoritative screen getter (conservative)', () => {
    const adapter = createAntigravityAdapter();
    expect(adapter.isSessionBusy!({ cliSessionId })).toBe(true);
  });

  it.each([NATIVE_ERROR_SCREEN, QUOTA_ERROR_SCREEN])('releases the stale transcript busy hold at a native error composer', screen => {
    expect(createAntigravityAdapter().isSessionBusy!({ cliSessionId, getCurrentScreen: () => screen })).toBe(false);
  });

  it('releases when the live TUI shows an empty composer at the ready footer', () => {
    const adapter = resume();
    expect(adapter.isSessionBusy!({
      cliSessionId,
      getCurrentScreen: () => RESUMED_IDLE_SCREEN,
    })).toBe(false);
  });

  it('releases when only a bare empty composer is visible (interruption notice scrolled away)', () => {
    const adapter = resume();
    expect(adapter.isSessionBusy!({
      cliSessionId,
      getCurrentScreen: () => PLAIN_IDLE_SCREEN,
    })).toBe(false);
  });

  it('stays busy when the live screen shows a running generation', () => {
    const adapter = createAntigravityAdapter();
    expect(adapter.isSessionBusy!({
      cliSessionId,
      getCurrentScreen: () => RESUMED_IDLE_SCREEN.replace('Accept-edits mode', 'esc to cancel'),
    })).toBe(true);
  });

  it('protects a live tool call behind the type-ahead composer, including after reattachment', () => {
    for (const adapter of [createAntigravityAdapter(), resume(true)]) {
      expect(adapter.isSessionBusy!({ cliSessionId, getCurrentScreen: () => PLAIN_IDLE_SCREEN })).toBe(true);
      expect(adapter.isSessionBusy!({ cliSessionId, isCliProcessAlive: () => false })).toBe(false);
    }
  });

  it('keeps a timestamped no-index cold tail stable across full and replacement, but not new work', () => {
    const path = transcriptPath();
    const tail = {
      source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2026-11-24T00:00:00Z', content: 'old work',
    };
    writeFileSync(path, JSON.stringify(tail) + '\n');
    const adapter = resume();
    const probe = () => adapter.isSessionBusy!({ cliSessionId, getCurrentScreen: () => PLAIN_IDLE_SCREEN });
    expect(probe()).toBe(false);

    const full = transcriptPath('transcript_full.jsonl');
    writeFileSync(full, JSON.stringify(tail) + '\n');
    expect(probe()).toBe(false);

    rmSync(full);
    const replacement = transcriptPath('replacement.jsonl');
    writeFileSync(replacement, JSON.stringify(tail) + '\n');
    rmSync(path);
    renameSync(replacement, path);
    expect(probe()).toBe(false);

    appendFileSync(path, JSON.stringify({ ...tail, created_at: '2026-11-24T00:01:00Z', content: 'new work' }) + '\n');
    expect(probe()).toBe(true);
  });

  it('distinguishes different no-index inputs even when their timestamps collide', () => {
    const path = transcriptPath();
    const tail = {
      source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2026-11-24T00:00:00Z', content: 'old work',
    };
    writeFileSync(path, JSON.stringify(tail) + '\n');
    const adapter = resume();
    const probe = () => adapter.isSessionBusy!({ cliSessionId, getCurrentScreen: () => PLAIN_IDLE_SCREEN });
    expect(probe()).toBe(false);
    appendFileSync(path, JSON.stringify({ ...tail, content: 'new work at the same timestamp' }) + '\n');
    expect(probe()).toBe(true);
  });

  it('observes compact-first progress while full is stale or half-written', () => {
    const path = transcriptPath();
    const tail = {
      source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2026-11-24T00:00:00Z', content: 'old work',
    };
    writeFileSync(path, JSON.stringify(tail) + '\n');
    const full = transcriptPath('transcript_full.jsonl');
    writeFileSync(full, JSON.stringify(tail) + '\n');
    const adapter = resume();
    const probe = () => adapter.isSessionBusy!({ cliSessionId, getCurrentScreen: () => PLAIN_IDLE_SCREEN });
    expect(probe()).toBe(false);

    appendFileSync(path, JSON.stringify({ type: 'GENERIC', step_index: 3, status: 'DONE', content: 'new tool result' }) + '\n');
    writeFileSync(full, JSON.stringify(tail) + '\n{"step_index":');
    expect(probe()).toBe(true);
  });

  it('does not release an equal-freshness busy/final disagreement', () => {
    const path = transcriptPath();
    const full = transcriptPath('transcript_full.jsonl');
    writeFileSync(full, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, status: 'DONE', tool_calls: [{ name: 'run_command' }] }) + '\n');
    const adapter = resume();
    const probe = () => adapter.isSessionBusy!({ cliSessionId, getCurrentScreen: () => PLAIN_IDLE_SCREEN });
    expect(probe()).toBe(false);

    appendFileSync(path, JSON.stringify({ type: 'GENERIC', step_index: 3, status: 'DONE', content: 'new tool result' }) + '\n');
    writeFileSync(full, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, status: 'DONE', content: 'old final' }) + '\n');
    const sameTime = new Date('2026-11-24T00:00:00Z');
    utimesSync(path, sameTime, sameTime);
    utimesSync(full, sameTime, sameTime);
    expect(probe()).toBe(true);
  });

  it('a newer closed compact final overtakes an older busy full tail', () => {
    const path = transcriptPath();
    const full = transcriptPath('transcript_full.jsonl');
    writeFileSync(full, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, status: 'DONE', tool_calls: [{ name: 'run_command' }] }) + '\n');
    const old = new Date('2026-11-24T00:00:00Z');
    utimesSync(full, old, old);
    writeFileSync(path, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, status: 'DONE', content: 'all done' }) + '\n');
    const newer = new Date('2026-11-25T00:00:00Z');
    utimesSync(path, newer, newer);
    const adapter = createAntigravityAdapter();
    expect(adapter.isSessionBusy!({
      cliSessionId,
      getCurrentScreen: () => PLAIN_IDLE_SCREEN,
      isCliProcessAlive: () => true,
    })).toBe(false);
  });

  it('treats a non-empty malformed compact tail as unknown work, not an older final', () => {
    const path = transcriptPath();
    writeFileSync(path, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, status: 'DONE', content: 'done' }) + '\n');
    const adapter = createAntigravityAdapter();
    const probe = () => adapter.isSessionBusy!({ cliSessionId, getCurrentScreen: () => PLAIN_IDLE_SCREEN });
    expect(probe()).toBe(false);

    appendFileSync(path, '{"type":"USER_INPUT"');
    expect(probe()).toBe(true);
    appendFileSync(path, ',"content":"new work"}\n');
    expect(probe()).toBe(true);
    appendFileSync(path, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, status: 'DONE', content: 'new final' }) + '\n');
    expect(probe()).toBe(false);
  });

  it('stops treating the cold-resume transcript as stale as soon as agy appends work', () => {
    const adapter = resume();
    const probe = () => adapter.isSessionBusy!({ cliSessionId, getCurrentScreen: () => PLAIN_IDLE_SCREEN });
    expect(probe()).toBe(false);
    const path = join(tmpHome, '.gemini', 'antigravity-cli', 'brain', cliSessionId, '.system_generated', 'logs', 'transcript.jsonl');
    appendFileSync(path, JSON.stringify({ type: 'CHECKPOINT' }) + '\n');
    expect(probe()).toBe(false);
    const full = join(path, '..', 'transcript_full.jsonl');
    writeFileSync(full, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, status: 'DONE', tool_calls: [{ name: 'run_command' }] }) + '\n');
    expect(probe()).toBe(false);
    appendFileSync(full, JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }] }) + '\n');
    expect(probe()).toBe(true);
    appendFileSync(full, JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'done' }) + '\n');
    // A full-only final in a later write generation closes the preceding work.
    const later = new Date(statSync(full).mtimeMs + 1_000);
    utimesSync(full, later, later);
    expect(probe()).toBe(false);
  });

  it('homedir() points at the sandboxed HOME so the transcript is actually read', () => {
    expect(homedir()).toBe(tmpHome);
  });
});

describe('antigravity adapter — high-level invariants', () => {
  it('exposes stable id, altScreen, readyPattern, and systemHints', () => {
    const a = createAntigravityAdapter('/usr/local/bin/agy');
    expect(a.id).toBe('antigravity');
    expect(a.altScreen).toBe(true);
    expect(a.readyPattern?.test('? for shortcuts')).toBe(true);
    expect(a.readyPattern?.test('esc to cancel')).toBe(false);
    expect(a.completionPattern).toBeUndefined();
    expect(Array.isArray(a.systemHints)).toBe(true);
    expect(a.systemHints!.length).toBeGreaterThan(0);
  });
});

describe('Antigravity explicit interruption viewport', () => {
  const interrupted = [
    '● Bash(sleep 30)',
    '  ⎿  Interrupted · What should Antigravity CLI do instead?',
    '────────────────────────',
    '>',
    '────────────────────────',
    '? for shortcuts          accept-edits · Gemini 3.8 Flash · high',
    '',
    '   ',
  ].join('\n');

  it('recognizes interrupted composer across plain, colored/CRLF, tall, box-stripped, and mode-placeholder forms', () => {
    expect(isAntigravityInterruptedScreen(interrupted)).toBe(true);
    const colored = '\x1b[?1049h\x1b[H\x1b[2J'
      + interrupted.split('\n').map(line => `\x1b[38;2;100;100;100m${line}\x1b[0m`).join('\r\n');
    expect(isAntigravityInterruptedScreen(colored)).toBe(true);
    const tall = interrupted + '\n'.repeat(10_000);
    expect(isAntigravityInterruptedScreen(tall)).toBe(true);
    expect(isAntigravityInterruptedScreen(tall + 'new output')).toBe(false);
    expect(isAntigravityInterruptedScreen(interrupted.replace(/[─━]/g, ''))).toBe(true);

    for (const composer of [
      '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
      '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
      '> Plan mode: research & plan only (shift+tab to cycle)',
      '> Best-of-N mode: fork into parallel arms and pick a winner (shift+tab to cycle)',
    ]) {
      expect(isAntigravityInterruptedScreen(interrupted.replace('\n>\n', `\n${composer}\n`)), composer).toBe(true);
    }
  });

  it('rejects stale history, drafted text, active work, or missing footer evidence', () => {
    for (const screen of [
      interrupted.replace('\n>\n', '\n> next request\n'),
      interrupted.replace('\n>\n', '\n> explain this shortcut (shift+tab to cycle)\n'),
      interrupted.replace('accept-edits', 'esc to cancel'),
      interrupted + '\n● Bash(next command)',
      interrupted.replace('────────────────────────\n>', 'A newer response\n>'),
      interrupted.replace('  ⎿  Interrupted · What should Antigravity CLI do instead?\n', ''),
      interrupted.replace('? for shortcuts', 'Allow this command?'),
      interrupted.replace('\n>\n', '\n> Accept-edits mode: file edits auto-approved (shift+tab to cycle) continue please\n'),
      '',
    ]) {
      expect(isAntigravityInterruptedScreen(screen)).toBe(false);
    }
  });
});
