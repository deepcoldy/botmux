import { describe, expect, it } from 'vitest';
import {
  doubaoComposerDraftEvidence,
  doubaoComposerSendMode,
  doubaoComposerState,
} from '../src/adapters/cli/doubao-screen.js';

const RULE = '─'.repeat(60);

/** A composer box with the ❯ row and continuation rows, plus the hint row
 *  under the closing rule — the layout captured from real Doubao screens. */
function screenWith(opts: {
  composerRows: string[];
  hint?: string;
  above?: string[];
}): string {
  return [
    ...(opts.above ?? ['◆ DONE-42']),
    RULE,
    ...opts.composerRows,
    RULE,
    ...(opts.hint === undefined ? [] : [opts.hint]),
    '  Default model · Default · /work',
  ].join('\n');
}

const emptyComposer = ['❯  Ask Doubao to do anything'];
const enterHint = '  Enter send · Ctrl+J newline';
const ctrlSHint = '  Enter newline · Ctrl+S send';

/** Render delivered lines the way Doubao draws a typed multiline draft: the
 *  first line on the ❯ row, remaining lines indented continuation rows. */
function fullDraftRows(content: string): string[] {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  return [`❯ ${lines[0] ?? ''}`, ...lines.slice(1).map(line => `  ${line}`)];
}

describe('doubaoComposerSendMode', () => {
  it('reads the Enter-send layout from the hint under the composer rule', () => {
    expect(doubaoComposerSendMode(screenWith({ composerRows: emptyComposer, hint: enterHint }))).toBe('enter');
    // 2.31 capture carried the extra `/ commands` suffix.
    expect(doubaoComposerSendMode(screenWith({
      composerRows: emptyComposer,
      hint: '  Enter send · Ctrl+J newline · / commands',
    }))).toBe('enter');
    // Tolerates ANSI styling around the hint.
    const ansi = screenWith({ composerRows: emptyComposer, hint: `\x1b[2m${enterHint.trim()}\x1b[0m` });
    expect(doubaoComposerSendMode(ansi)).toBe('enter');
  });

  it('reads the Ctrl+S-send layout from the hint and from the placeholder row', () => {
    expect(doubaoComposerSendMode(screenWith({ composerRows: emptyComposer, hint: ctrlSHint }))).toBe('ctrl-s');
    // Some builds render the key line as the empty-composer placeholder itself.
    expect(doubaoComposerSendMode(screenWith({
      composerRows: ['❯ Enter newline · Ctrl+S send'],
      hint: undefined,
    }))).toBe('ctrl-s');
    // Looser spacing / bullet variants still parse.
    expect(doubaoComposerSendMode(screenWith({
      composerRows: emptyComposer,
      hint: 'Enter  send • Ctrl+J  newline',
    }))).toBe('enter');
  });

  it('returns undefined when no hint is readable instead of guessing', () => {
    expect(doubaoComposerSendMode(screenWith({ composerRows: emptyComposer }))).toBeUndefined();
    expect(doubaoComposerSendMode('Good morning\nmodel: Doubao · High')).toBeUndefined();
  });

  it('does not let a hint quoted in the conversation select the mode', () => {
    // The exact Enter-send phrase appears far above the live composer box,
    // whose own hint row is absent (degraded snapshot / different layout).
    const quoted = [
      'Earlier answer quoted the footer: Enter send · Ctrl+J newline',
      ...Array.from({ length: 20 }, () => ''),
      RULE,
      ...emptyComposer,
      RULE,
      '  Default model · Default · /work',
    ].join('\n');
    expect(doubaoComposerSendMode(quoted)).toBeUndefined();
  });
});

describe('doubaoComposerDraftEvidence (issue #4550 long multiline confirmation)', () => {
  const fourLines = [
    '请只回复 OK，不运行工具。',
    '样例第一行',
    '样例第二行',
    '样例第三行',
  ].join('\n');
  const fourLinesWithTab = [
    '第一行内容',
    '第二行内容',
    '第三行\t行内 Tab',
    '第四行内容',
  ].join('\n');
  const threeLinesWithTab = ['line one', 'line two\twith tab', 'line three'].join('\n');

  it('accepts a fully visible 3-line draft (the existing control case)', () => {
    const screen = screenWith({ composerRows: fullDraftRows(threeLinesWithTab), hint: enterHint });
    expect(doubaoComposerState(screen)).toBe('draft');
    expect(doubaoComposerDraftEvidence(screen, threeLinesWithTab)).toEqual({ kind: 'full' });
  });

  it('accepts a fully visible 4+ line draft instead of bailing on the line count', () => {
    // The old predicate returned false for every >=4-line content even when
    // all rows were on screen, which blocked the Enter key in the raw path.
    for (const content of [fourLines, fourLinesWithTab]) {
      const screen = screenWith({ composerRows: fullDraftRows(content), hint: enterHint });
      expect(doubaoComposerDraftEvidence(screen, content)).toEqual({ kind: 'full' });
    }
    const five = `${fourLines}\n第五行`;
    expect(doubaoComposerDraftEvidence(
      screenWith({ composerRows: fullDraftRows(five), hint: enterHint }), five,
    ).kind).toBe('full');
  });

  it('accepts a collapse chip only when its line count matches the content', () => {
    const chip4 = screenWith({ composerRows: ['❯ [Pasted text #1 +3 lines]'], hint: enterHint });
    expect(doubaoComposerDraftEvidence(chip4, fourLines)).toEqual({
      kind: 'collapsed', pasteNumber: 1, hiddenLines: 3,
    });

    // CRLF content counts lines the same way.
    const crlf = fourLines.replace(/\n/g, '\r\n');
    expect(doubaoComposerDraftEvidence(chip4, crlf).kind).toBe('collapsed');

    const chip5 = screenWith({ composerRows: ['❯ [Pasted text #2 +4 lines]'], hint: ctrlSHint });
    expect(doubaoComposerDraftEvidence(chip5, `${fourLines}\n第五行`)).toMatchObject({ kind: 'collapsed', pasteNumber: 2 });

    // A 3-line paste folds to +2 under the same (+L-1) convention.
    const chip3 = screenWith({ composerRows: ['❯ [Pasted text #1 +2 lines]'], hint: enterHint });
    expect(doubaoComposerDraftEvidence(chip3, threeLinesWithTab).kind).toBe('collapsed');
  });

  it('rejects a chip whose line count disagrees with the delivered content', () => {
    // A same-shaped chip for a different-length replacement is not proof.
    const wrongCount = screenWith({ composerRows: ['❯ [Pasted text #1 +2 lines]'], hint: enterHint });
    expect(doubaoComposerDraftEvidence(wrongCount, fourLines)).toEqual({ kind: 'none' });

    const tooMany = screenWith({ composerRows: ['❯ [Pasted text #9 +99 lines]'], hint: enterHint });
    expect(doubaoComposerDraftEvidence(tooMany, fourLines)).toEqual({ kind: 'none' });
  });

  it('classifies an anchored chip row before full-text equality (chip-shaped payload)', () => {
    // R3 ordering regression: the delivered content can itself normalize to
    // the chip label text (a chip-shaped 4-line Tab payload). The anchored ❯
    // row is then an opaque chip placeholder, not draft text. Running the
    // full comparison first would misread the chip as exact `full` evidence
    // and authorize the submit key for a replaced draft; chip classification
    // must win.
    const chipShaped = '[Pasted\ntext\n#2 +3\nlines]\t';
    const screen = screenWith({ composerRows: ['❯ [Pasted text #2 +3 lines]'], hint: enterHint });
    expect(doubaoComposerDraftEvidence(screen, chipShaped)).toEqual({
      kind: 'collapsed', pasteNumber: 2, hiddenLines: 3,
    });
  });

  it('fails closed when the chip label wraps across the anchor and a continuation row', () => {
    // R4 form 1: a narrow viewport wraps the chip label so the anchored ❯ row
    // is `[Pasted text #2 +3` and the indented continuation is `lines]`.
    // Reconstruction rejoins them into the canonical marker; the exact-anchor
    // chip regex misses the split, so a marker veto on the reconstructed text
    // is required before the full equality can misread it as `full`.
    const chipShaped = '[Pasted\ntext\n#2 +3\nlines]\t';
    const wrapped = screenWith({
      composerRows: ['❯ [Pasted text #2 +3', '  lines]'],
      hint: enterHint,
    });
    expect(doubaoComposerDraftEvidence(wrapped, chipShaped)).toEqual({ kind: 'none' });
  });

  it('fails closed when a chip marker is embedded with visible prefix/suffix text', () => {
    // R4 form 2: the composer row mixes visible text with an opaque chip
    // marker. Even when the delivered content normalizes to the whole row, the
    // marker denotes hidden/folded content and must veto `full` evidence.
    const embedded = '请看 [Pasted text #2 +3 lines] 这段说明';
    const screen = screenWith({ composerRows: [`❯ ${embedded}`], hint: enterHint });
    expect(doubaoComposerDraftEvidence(screen, embedded)).toEqual({ kind: 'none' });
  });

  it('fails closed when the chip label wraps inside the word "lines"', () => {
    // R5: a narrow viewport can split a marker token mid-word (`li` on the
    // anchor row, `nes` on the indented continuation). Whitespace-tolerant
    // marker matching still sees `li nes` and misses `lines`; compacting ALL
    // whitespace before matching the marker skeleton rejoins every wrap point.
    const splitToken = '[Pasted\ntext\n#2 +3 li\nnes]\t';
    const screen = screenWith({
      composerRows: ['❯ [Pasted text #2 +3 li', '  nes]'],
      hint: enterHint,
    });
    expect(doubaoComposerDraftEvidence(screen, splitToken)).toEqual({ kind: 'none' });
  });

  it('does not treat the chip text as a suffix match inside a real draft row', () => {
    // The chip must be the ENTIRE composer row; a draft that merely mentions
    // the label shape is a different draft and must not authorize the key.
    const suffixRow = screenWith({
      composerRows: ['❯ 请看 [Pasted text #1 +3 lines] 这段说明'],
      hint: enterHint,
    });
    expect(doubaoComposerDraftEvidence(suffixRow, fourLines)).toEqual({ kind: 'none' });
  });

  it('rejects a draft the user replaced with different visible text', () => {
    const replaced = screenWith({
      composerRows: ['❯ 这是人工在终端里替换后的另一段草稿'],
      hint: enterHint,
    });
    expect(doubaoComposerDraftEvidence(replaced, fourLines)).toEqual({ kind: 'none' });
    // The state reader still reports a parked draft so diagnosis/quarantine work.
    expect(doubaoComposerState(replaced)).toBe('draft');
  });

  it('returns none for an empty, unknown or box-less screen', () => {
    const empty = screenWith({ composerRows: emptyComposer, hint: enterHint });
    expect(doubaoComposerDraftEvidence(empty, fourLines)).toEqual({ kind: 'none' });
    expect(doubaoComposerDraftEvidence('Good morning\nmodel: Doubao · High', fourLines)).toEqual({ kind: 'none' });
    expect(doubaoComposerDraftEvidence('', fourLines)).toEqual({ kind: 'none' });
  });

  it('normalizes whitespace so wrapped/indented rendering still compares equal', () => {
    const messy = screenWith({
      composerRows: ['❯  第一行内容  ', '  第二行内容', '  第三行\t行内 Tab', '  第四行内容'],
      hint: enterHint,
    });
    expect(doubaoComposerDraftEvidence(messy, fourLinesWithTab)).toEqual({ kind: 'full' });
  });
});
