/**
 * Doubao TUI screen evidence, kept free of adapter/registry imports so the
 * submit-failure diagnosis can read the composer too.
 */
import { busyProbeRegion } from '../../utils/busy-probe.js';
import { stripAnsiScreenText } from '../../utils/idle-detector.js';

/**
 * Busy footer drawn directly above the composer while a turn runs:
 * `✦ Responding… (3s • esc to interrupt)` / `◈ Running tool… (8s • esc to interrupt)`.
 * The leading glyph animates and the counter ticks every second, so only the
 * static `esc to interrupt)` tail is anchored. It disappears when the turn ends
 * (replaced by `Worked for Ns` in the transcript). Verified on doubao 2.31.0;
 * 2.37.2 still renders `(<n>s • esc to interrupt)` while a turn or send runs.
 */
export const DOUBAO_BUSY_FOOTER = /esc to interrupt\)/;

/**
 * Doubao's own send queue. Enter moves the composer text into it and clears
 * the composer; the queue is pumped only while no turn runs, so input that
 * arrives during a turn is drawn under the composer as
 * `1 queued · <prompt> · Ctrl+Q manage` (`Queue paused · …` once a send was
 * refused) and reaches assignment.md only when the running work ends.
 * Verified against the 2.37.2 TUI source (entry-cli-router).
 */
export const DOUBAO_QUEUE_LINE = /^\s*(?:Queue paused · )?\d+ queued · /m;

const DOUBAO_COMPOSER_RULE = /^\s*─{8,}\s*$/;
const DOUBAO_COMPOSER_PLACEHOLDER = /^(?:Ask Doubao to do anything|Enter newline · Ctrl\+S send)$/;

/**
 * The two composer key layouts Doubao ships, read from the live hint next to
 * the composer box:
 *  - `enter`: `Enter send · Ctrl+J newline` — CR/Enter submits and LF/Ctrl+J
 *    inserts a line. Sending Ctrl+S (`\x13`) in this layout is unbound and
 *    Doubao renders a literal `^S` into the draft, so the turn never submits
 *    (issue #4550, reproduced on 2.36.2 and 2.39.2).
 *  - `ctrl-s`: `Enter newline · Ctrl+S send` — Enter inserts a line and
 *    Ctrl+S submits (the layout botmux historically assumed).
 * Whitespace around the middle dot is tolerated because snapshots come from
 * different render paths; the key words and their pairing are anchored.
 */
export type DoubaoSendMode = 'enter' | 'ctrl-s';

const DOUBAO_ENTER_SEND_HINT = /Enter\s+send\s*[·•]\s*Ctrl\+J\s+newline/;
const DOUBAO_CTRL_SEND_HINT = /Enter\s+newline\s*[·•]\s*Ctrl\+S\s+send/;

/** A 4+ line paste folded to Doubao's own chip. The row is the whole composer
 *  body: `[Pasted text #<pasteNumber> +<hiddenLines> lines]`. The `+M` count
 *  is the number of hidden continuation lines, so L delivered lines render as
 *  `+ (L - 1) lines` (modeled on the 2.37 composer source). */
const DOUBAO_PASTE_CHIP_RE = /^\s*❯\s*\[Pasted text #(\d+)\s*\+\s*(\d+)\s*lines\]\s*$/i;
/**
 * Chip marker skeleton matched against the reconstructed composer text with
 * ALL whitespace removed. Terminal wrapping can split the label at arbitrary
 * points — between tokens, around digits/punctuation, or inside a word
 * (`li` / `nes`) — and whitespace normalization alone leaves the intra-word
 * break as a space. Compacting every whitespace run rejoins all such breaks,
 * so any chip form (exact row, wrapped rows, embedded prefix/suffix) matches.
 * A match means the row contains opaque chip placeholder content and must
 * never be `full` evidence (#4562 R4/R5).
 */
const DOUBAO_PASTE_CHIP_COMPACT_RE = /\[Pastedtext#\d+\+\d+lines\]/i;

export type DoubaoComposerState = 'empty' | 'draft' | 'unknown';

/** Locate the bottom-most composer `❯` row that sits directly under a
 *  horizontal rule — the same box anchor every composer reader uses. */
function findDoubaoComposerAnchor(lines: readonly string[]): { index: number; body: string } | undefined {
  for (let i = lines.length - 1; i > 0; i--) {
    const row = /^\s*❯\s?(.*)$/.exec(lines[i]!);
    if (!row || !DOUBAO_COMPOSER_RULE.test(lines[i - 1]!)) continue;
    return { index: i, body: row[1]! };
  }
  return undefined;
}

/**
 * What the composer box holds on an authoritative screen. The box is the
 * `❯ ` row directly under a horizontal rule (2.37: `❯ <text>`, continuation
 * rows indented, a 4+ line paste collapsed to `[Pasted text #N +M lines]`);
 * an empty composer renders its placeholder there. `unknown` when no such row
 * is on screen (startup, a panel covering the conversation).
 */
export function doubaoComposerText(screen: string): string | undefined {
  const lines = stripAnsiScreenText(screen).split(/\r?\n/);
  const anchor = findDoubaoComposerAnchor(lines);
  if (!anchor) return undefined;
  // Continuation rows are indented and sit between the ❯ row and the closing
  // rule. A blank first visual row does not make a multiline draft empty.
  const body = [anchor.body];
  for (let j = anchor.index + 1; j < lines.length && !DOUBAO_COMPOSER_RULE.test(lines[j]!); j++) {
    const continuation = /^\s+(.*)$/.exec(lines[j]!);
    if (!continuation) break;
    body.push(continuation[1]!);
  }
  const text = body.join(' ').trim();
  return DOUBAO_COMPOSER_PLACEHOLDER.test(text) ? '' : text;
}

/**
 * Read the send-key layout from the hint in the composer neighborhood. The
 * hint is either the row immediately below the box's closing rule
 * (`  Enter send · Ctrl+J newline · / commands`) or, on builds that use the
 * key line as the empty-composer placeholder, the `❯` row itself. Scanning
 * only that neighborhood keeps the same phrase quoted in the conversation
 * from selecting the wrong submit key. `undefined` when no hint is readable;
 * callers keep the historical Ctrl+S default rather than guessing.
 */
export function doubaoComposerSendMode(screen: string): DoubaoSendMode | undefined {
  const lines = stripAnsiScreenText(screen).split(/\r?\n/);
  const anchor = findDoubaoComposerAnchor(lines);
  if (!anchor) return undefined;
  const neighborhood = [
    lines[anchor.index]!,
    lines[anchor.index + 1] ?? '',
    lines[anchor.index + 2] ?? '',
    lines[anchor.index + 3] ?? '',
  ].join('\n');
  if (DOUBAO_ENTER_SEND_HINT.test(neighborhood)) return 'enter';
  if (DOUBAO_CTRL_SEND_HINT.test(neighborhood)) return 'ctrl-s';
  return undefined;
}

export function doubaoComposerState(screen: string): DoubaoComposerState {
  const text = doubaoComposerText(screen);
  return text === undefined ? 'unknown' : text ? 'draft' : 'empty';
}

export type DoubaoDraftEvidence =
  | { kind: 'full' }
  | { kind: 'collapsed'; pasteNumber: number; hiddenLines: number }
  | { kind: 'none' };

function normalizeDraftText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function doubaoComposerPasteChip(screen: string): { pasteNumber: number; hiddenLines: number } | undefined {
  const lines = stripAnsiScreenText(screen).split(/\r?\n/);
  const anchor = findDoubaoComposerAnchor(lines);
  if (!anchor) return undefined;
  const match = DOUBAO_PASTE_CHIP_RE.exec(lines[anchor.index]!);
  if (!match) return undefined;
  return { pasteNumber: Number(match[1]), hiddenLines: Number(match[2]) };
}

/**
 * Grade the screen evidence that the composer currently holds exactly the
 * draft the adapter just wrote (`content` is the delivered body, before any
 * submit key):
 *
 *  - `full`: every line is visible (❯ row plus indented continuation rows)
 *    and the whitespace-normalized reconstructed draft equals the content.
 *    Exact content proof; valid at any line count, including 4+ line drafts
 *    that stay fully rendered.
 *  - `collapsed`: a long paste is folded to Doubao's own chip. The anchored ❯
 *    row is EXACTLY the chip shape and its hidden-line count agrees with the
 *    delivered line count. This is a shape/count grade only: the chip hides
 *    the text and its paste number does not bind ownership, so a settled
 *    same-line-count human replacement renders the same grade. The write loop
 *    therefore never authorizes the submit key on `collapsed`; only `full`
 *    is content proof. A bare suffix (`[Pasted text …]` anywhere), an
 *    unrelated chip, or a disagreeing count is `none`.
 *  - `none`: empty, unknown, or a different/unprovable draft.
 */
export function doubaoComposerDraftEvidence(screen: string, content: string): DoubaoDraftEvidence {
  const wanted = normalizeDraftText(content.replace(/\r\n?/g, '\n'));
  // Classify the anchored ❯ row as an opaque collapse chip BEFORE the full
  // text comparison. The chip label is placeholder rendering, not draft
  // text: if the delivered content itself normalizes to the chip label (a
  // chip-shaped payload), full-first equality would misread the chip as
  // exact `full` evidence and authorize the key for a replaced draft (#4562
  // R3). A chip row is never `full`; a count mismatch is `none`.
  const chip = doubaoComposerPasteChip(screen);
  if (chip) {
    const lineCount = content.replace(/\r\n?/g, '\n').split('\n').length;
    if (chip.hiddenLines === lineCount - 1) {
      return { kind: 'collapsed', pasteNumber: chip.pasteNumber, hiddenLines: chip.hiddenLines };
    }
    return { kind: 'none' };
  }
  const text = doubaoComposerText(screen);
  if (text !== undefined) {
    const normalizedText = normalizeDraftText(text);
    // Compact all whitespace before the marker test so a chip label wrapped at
    // any point (including inside `lines`) is still recognized and vetoes the
    // full-text equality.
    if (DOUBAO_PASTE_CHIP_COMPACT_RE.test(normalizedText.replace(/\s+/g, ''))) {
      return { kind: 'none' };
    }
    if (normalizedText === wanted) return { kind: 'full' };
  }
  return { kind: 'none' };
}

/** Doubao is visibly still holding input it already took: a turn is running
 *  (busy footer) or its own send queue is drawn. Either way it writes the
 *  native user record by itself once that work ends — an unstarted head is
 *  not yet evidence of a lost turn. Read from the screen tail, like the busy
 *  probe, so quoted footer text in the conversation does not count. */
export function doubaoScreenHoldsSubmittedInput(screen: string): boolean {
  const region = busyProbeRegion(screen);
  return DOUBAO_BUSY_FOOTER.test(region) || DOUBAO_QUEUE_LINE.test(region);
}

/** Doubao holds no pending input: empty composer, no running turn, nothing in
 *  its own send queue. A refused draft that is no longer on screen can then
 *  only have been cleared or replaced by hand. */
export function doubaoScreenShowsNoPendingInput(screen: string): boolean {
  return doubaoComposerState(screen) === 'empty' && !doubaoScreenHoldsSubmittedInput(screen);
}
