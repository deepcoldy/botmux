/**
 * Regression for issue #4550: Doubao on the raw PTY backend (the worker wraps
 * PtyBackend with a handle that only exposes `write` + the xterm viewport
 * snapshot) must detect the composer's send-key layout and send the body and
 * the mode-selected submit key as separate writes. Control-bearing text takes
 * the bracketed-paste path, whose submit key is gated on graded screen
 * evidence (full draft or a stable, line-count-consistent collapse chip).
 *
 * The harness mirrors `adapterInputHandle` for doubao + PtyBackend: no
 * sendSpecialKeys / pasteText / submitUnbracketedText — only byte writes and
 * screen captures. A virtual clock keeps the poll budgets instant.
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDoubaoAdapter } from '../src/adapters/cli/doubao.js';
import { wrapBracketedPaste } from '../src/adapters/cli/tui-input.js';
import type { PtyHandle } from '../src/adapters/cli/types.js';

const SID = '38450922917357570';
const RULE = '─'.repeat(60);
const HINT_ENTER = '  Enter send · Ctrl+J newline';
const HINT_CTRL_S = '  Enter newline · Ctrl+S send';
const EMPTY_ROWS = ['❯  Ask Doubao to do anything'];

const FOUR_LINES = [
  '请只回复 OK，不运行工具。',
  '样例第一行',
  '样例第二行',
  '样例第三行',
].join('\n');
const FOUR_LINES_TAB = [
  '第一行内容',
  '第二行内容',
  '第三行\t行内 Tab',
  '第四行内容',
].join('\n');
const THREE_LINES_TAB = ['line one', 'line two\twith tab', 'line three'].join('\n');

function virtualClock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
}

type ComposerFor = (log: readonly string[], captureNo: number) => string[];

interface RawHarness {
  pty: PtyHandle;
  log: string[];
  captureCount: () => number;
}

/** Scripted raw-PTY handle whose screen is rebuilt from the write log. */
function rawHarness(
  composerFor: ComposerFor,
  hint?: string,
  onWrite?: (data: string, log: string[]) => void,
): RawHarness {
  const log: string[] = [];
  let captureNo = 0;
  const pty: PtyHandle = {
    write(data: string): boolean {
      log.push(data);
      onWrite?.(data, log);
      return true;
    },
    async captureViewportAsync(): Promise<string> {
      captureNo += 1;
      return [
        '◆ conversation tail',
        RULE,
        ...composerFor(log, captureNo),
        RULE,
        ...(hint ? [hint] : []),
        '  Default model · Default · /work',
      ].join('\n');
    },
  };
  return { pty, log, captureCount: () => captureNo };
}

const keyAlreadySent = (log: readonly string[]): boolean => log.some(w => w === '\r' || w === '\x13');
const pasteFrameFor = (content: string): string => wrapBracketedPaste(content);

/** Doubao draws a multiline draft with the first line on the ❯ row and the
 *  remaining lines as indented continuation rows. */
function fullDraftRows(content: string): string[] {
  const lines = content.split('\n');
  return [`❯ ${lines[0] ?? ''}`, ...lines.slice(1).map(line => `  ${line}`)];
}

/** Fully visible multiline draft rows once the exact body was written raw. */
function fullDraftComposer(content: string): ComposerFor {
  return (log) => {
    if (keyAlreadySent(log) || !log.includes(content)) return EMPTY_ROWS;
    return fullDraftRows(content);
  };
}

/** Fully visible rows after a bracketed-paste frame carried the content. */
function fullPasteDraftComposer(content: string): ComposerFor {
  const rows = fullDraftRows(content);
  return (log) => {
    if (keyAlreadySent(log) || !log.includes(pasteFrameFor(content))) return EMPTY_ROWS;
    return rows;
  };
}

/** Collapsed chip once the bracketed frame was written; the chip number can
 *  vary per capture to model a redrawing / replaced chip, or be pinned to a
 *  fixed number to model a settled replacement paste. */
function chipComposer(content: string, options: { varyingNumber?: boolean; fixedNumber?: number; hiddenLines?: number } = {}): ComposerFor {
  const hidden = options.hiddenLines ?? content.split('\n').length - 1;
  return (log, captureNo) => {
    if (keyAlreadySent(log)) return EMPTY_ROWS;
    if (!log.includes(pasteFrameFor(content))) return EMPTY_ROWS;
    const number = options.varyingNumber ? captureNo : (options.fixedNumber ?? 1);
    return [`❯ [Pasted text #${number} +${hidden} lines]`];
  };
}

/** A different draft that only appears after the adapter's first write: the
 *  initial screen must still be empty, otherwise the pre-write empty check
 *  correctly refuses before any byte is sent. */
function replacedDraftComposer(text: string): ComposerFor {
  return (log) => {
    if (keyAlreadySent(log) || log.length === 0) return EMPTY_ROWS;
    return [`❯ ${text}`];
  };
}

function createBoundAdapter() {
  const adapter = createDoubaoAdapter('/bin/doubao', { submitClock: virtualClock() });
  adapter.buildArgs({ sessionId: 's', resume: true, resumeSessionId: SID });
  return adapter;
}

function recheckOf(result: unknown): (() => unknown) | undefined {
  return (result as { recheck?: unknown } | undefined)?.recheck as (() => unknown) | undefined;
}

describe('doubao raw PTY submit choreography (#4550)', () => {
  it.each([
    ['Enter send', HINT_ENTER, '\r'],
    ['Ctrl+S send', HINT_CTRL_S, '\x13'],
  ])('writes a >=4-line plain draft as body then the %s submit key', async (_label, hint, keyByte) => {
    const harness = rawHarness(fullDraftComposer(FOUR_LINES), hint);
    const adapter = createBoundAdapter();

    const result = await adapter.writeInput(harness.pty, FOUR_LINES);

    expect(harness.log).toEqual([FOUR_LINES, keyByte]);
    expect(harness.log[0]).not.toContain('\x13');
    expect(harness.log[0]).toContain('\n');
    // No receipt source in this harness: the post-key wait ends unverified.
    expect(result).toBeUndefined();
    expect(harness.captureCount()).toBeGreaterThanOrEqual(2);
  });

  it('withholds the key for a stable line-count-consistent collapsed chip (the chip is opaque)', async () => {
    // Our own 4-line Tab paste folds to a stable `[Pasted text #1 +3 lines]`
    // with the matching count. The chip hides the text and exposes no ownership
    // proof, so count + stability must not authorize the submit key (#4550
    // acceptance: never key off suffix/line count alone).
    const harness = rawHarness(chipComposer(FOUR_LINES_TAB), HINT_ENTER);
    const adapter = createBoundAdapter();

    const result = await adapter.writeInput(harness.pty, FOUR_LINES_TAB);

    expect(harness.log).toEqual([pasteFrameFor(FOUR_LINES_TAB)]);
    expect(harness.log[0]).toContain('\t');
    expect(result).toMatchObject({ submitted: false });
    expect(typeof recheckOf(result)).toBe('function');
  });

  it('withholds the key for a settled same-size replacement chip with another paste number', async () => {
    // R2 adversarial regression (review #4562): after our paste A, a human
    // clears the box and pastes a different 4-line draft B before the adapter's
    // readiness polls settle. B renders a stable `[Pasted text #2 +3 lines]`
    // — same line count, same stable signature across polls, different content
    // and paste number. Count + two-observation stability would otherwise
    // authorize Enter and submit B. The opaque chip must never send the key.
    const harness = rawHarness(chipComposer(FOUR_LINES_TAB, { fixedNumber: 2 }), HINT_ENTER);
    const adapter = createBoundAdapter();

    const result = await adapter.writeInput(harness.pty, FOUR_LINES_TAB);

    expect(harness.log).toEqual([pasteFrameFor(FOUR_LINES_TAB)]);
    expect(harness.log[0]).toContain('\t');
    expect(harness.log.join('')).not.toContain('\r');
    expect(harness.log.join('')).not.toContain('\x13');
    expect(result).toMatchObject({ submitted: false });
    expect(typeof recheckOf(result)).toBe('function');
  });

  it('does not let a chip-shaped payload be read as full evidence (chip-first ordering)', async () => {
    // R3 ordering regression: the delivered content itself normalizes to the
    // chip label (`[Pasted text #2 +3 lines]`) and the screen shows the stable
    // `#2 +3` chip. Grading full-text equality before chip classification
    // would return `full` and send CR for the opaque chip row; chip-first
    // classification must park it and withhold the key.
    const chipShaped = '[Pasted\ntext\n#2 +3\nlines]\t';
    const harness = rawHarness(chipComposer(chipShaped, { fixedNumber: 2, hiddenLines: 3 }), HINT_ENTER);
    const adapter = createBoundAdapter();

    const result = await adapter.writeInput(harness.pty, chipShaped);

    expect(harness.log).toEqual([pasteFrameFor(chipShaped)]);
    expect(harness.log[0]).toContain('\t');
    expect(result).toMatchObject({ submitted: false });
    expect(typeof recheckOf(result)).toBe('function');
  });

  it('withholds the key when a narrow viewport wraps the chip label across rows', async () => {
    // R4 form 1 end-to-end: the chip marker is split over the ❯ anchor row
    // (`[Pasted text #2 +3`) and an indented continuation (`lines]`); the
    // composer reconstruction rejoins them. The chip-marker veto in the
    // evidence grader must park the draft instead of reading it as `full`.
    const chipShaped = '[Pasted\ntext\n#2 +3\nlines]\t';
    const wrappedChipComposer: ComposerFor = (log) => {
      if (keyAlreadySent(log)) return EMPTY_ROWS;
      if (!log.includes(pasteFrameFor(chipShaped))) return EMPTY_ROWS;
      return ['❯ [Pasted text #2 +3', '  lines]'];
    };
    const harness = rawHarness(wrappedChipComposer, HINT_ENTER);
    const adapter = createBoundAdapter();

    const result = await adapter.writeInput(harness.pty, chipShaped);

    expect(harness.log).toEqual([pasteFrameFor(chipShaped)]);
    expect(result).toMatchObject({ submitted: false });
    expect(typeof recheckOf(result)).toBe('function');
  });

  it('withholds the key when the chip label wraps inside the word lines', async () => {
    // R5 end-to-end: the marker splits mid-token (`... +3 li` / `  nes]`);
    // the whitespace-tolerant marker check misses the broken `lines`, but the
    // compact-marker veto must still park the draft and withhold the key.
    const splitToken = '[Pasted\ntext\n#2 +3 li\nnes]\t';
    const splitWrapComposer: ComposerFor = (log) => {
      if (keyAlreadySent(log)) return EMPTY_ROWS;
      if (!log.includes(pasteFrameFor(splitToken))) return EMPTY_ROWS;
      return ['❯ [Pasted text #2 +3 li', '  nes]'];
    };
    const harness = rawHarness(splitWrapComposer, HINT_ENTER);
    const adapter = createBoundAdapter();

    const result = await adapter.writeInput(harness.pty, splitToken);

    expect(harness.log).toEqual([pasteFrameFor(splitToken)]);
    expect(result).toMatchObject({ submitted: false });
    expect(typeof recheckOf(result)).toBe('function');
  });

  it('sends Enter for a 3-line Tab paste once the full draft is visible (control case)', async () => {
    const harness = rawHarness(fullPasteDraftComposer(THREE_LINES_TAB), HINT_ENTER);
    const adapter = createBoundAdapter();

    await adapter.writeInput(harness.pty, THREE_LINES_TAB);

    // The control content contains a Tab, so it takes the bracketed-paste
    // frame; the fully visible 3-line draft then authorizes Enter immediately.
    expect(harness.log).toEqual([pasteFrameFor(THREE_LINES_TAB), '\r']);
  });

  it('withholds the key when a >=4-line paste is followed by a replaced visible draft', async () => {
    const harness = rawHarness(replacedDraftComposer('这是人工替换后的另一段草稿'), HINT_ENTER);
    const adapter = createBoundAdapter();

    const result = await adapter.writeInput(harness.pty, FOUR_LINES_TAB);

    expect(harness.log).toEqual([pasteFrameFor(FOUR_LINES_TAB)]);
    expect(result).toMatchObject({ submitted: false });
    expect(typeof recheckOf(result)).toBe('function');
  });

  it('withholds the key when the collapse chip line count disagrees with the paste', async () => {
    // Our 4-line paste expects `+3 lines`; the screen shows `+2` — a different
    // draft or a corrupted render.
    const harness = rawHarness(chipComposer(FOUR_LINES_TAB, { hiddenLines: 2 }), HINT_ENTER);
    const adapter = createBoundAdapter();

    const result = await adapter.writeInput(harness.pty, FOUR_LINES_TAB);

    expect(harness.log).toEqual([pasteFrameFor(FOUR_LINES_TAB)]);
    expect(result).toMatchObject({ submitted: false });
    expect(typeof recheckOf(result)).toBe('function');
  });

  it('withholds the key when the chip never stays stable (redrawing replacement)', async () => {
    const harness = rawHarness(chipComposer(FOUR_LINES_TAB, { varyingNumber: true }), HINT_ENTER);
    const adapter = createBoundAdapter();

    const result = await adapter.writeInput(harness.pty, FOUR_LINES_TAB);

    expect(harness.log).toHaveLength(1);
    expect(harness.log[0]).toBe(pasteFrameFor(FOUR_LINES_TAB));
    expect(result).toMatchObject({ submitted: false });
    expect(typeof recheckOf(result)).toBe('function');
  });

  it('withholds the key when no draft evidence appears before the budget lapses', async () => {
    // Composer stays empty after the paste frame (delivery/render failure).
    const harness = rawHarness(() => EMPTY_ROWS, HINT_ENTER);
    const adapter = createBoundAdapter();

    const result = await adapter.writeInput(harness.pty, FOUR_LINES_TAB);

    expect(harness.log).toEqual([pasteFrameFor(FOUR_LINES_TAB)]);
    expect(result).toMatchObject({ submitted: false });
    expect(typeof recheckOf(result)).toBe('function');
  });

  it('confirms the Enter-mode long plain submit through the native assignment receipt', async () => {
    // End-to-end of the #4550 path: the raw handle writes the 4-line body and
    // a separate CR; the bound session's own assignment.md gains the turn and
    // the adapter returns the proven session id instead of an unverified miss.
    const home = mkdtempSync(join(tmpdir(), 'doubao-4550-receipt-'));
    const oldHome = process.env.HOME;
    const oldXdg = process.env.XDG_DATA_HOME;
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = join(home, '.local', 'share');
    const systemDir = join(home, '.local', 'share', 'doubao_cli', 'agent_mode', '100',
      'workspace', '.sessions', SID, 'agents', 'main', 'system');
    mkdirSync(systemDir, { recursive: true });
    const assignment = join(systemDir, 'assignment.md');
    writeFileSync(assignment, '# Assignment\n- Role: main\n\n');
    try {
      const harness = rawHarness(fullDraftComposer(FOUR_LINES), HINT_ENTER, (data) => {
        if (data === '\r') {
          writeFileSync(assignment, `## [2026-12-04T00:00:00Z] 需求\n${FOUR_LINES}\n\n`, { flag: 'a' });
        }
      });
      const adapter = createBoundAdapter();

      const result = await adapter.writeInput(harness.pty, FOUR_LINES);

      expect(harness.log).toEqual([FOUR_LINES, '\r']);
      expect(result).toEqual({ submitted: true, cliSessionId: SID, ownershipProven: true });
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
      if (oldXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = oldXdg;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
