/**
 * TRAE CLI (traex / traecli) native question page — the `AskUserQuestion`
 * tool's "Questions" panel that replaces the composer while the agent waits
 * for the user to pick an option.
 *
 * Every anchor below was captured from a real traecli 0.214.1 TUI
 * (test/fixtures/traex-question/, tmux 160x50 / 120x40 / 80x24, plain and
 * `capture-pane -e`):
 *
 *   Question 1/3 (3 unanswered)              header; the count is omitted once
 *   Which database should the new service use?     nothing is left unanswered
 *   ❯ 1. PostgreSQL (Recommended)  Mature, strong consistency
 *     2. MySQL                     Widely deployed
 *     3. None of the above         Optionally, add details in notes (tab).
 *   tab add notes  |  enter submit answer  |  ←/→ navigate questions  |  esc interrupt
 *
 *  - The last option is always the one TRAE adds itself: "None of the above"
 *    (single choice, 0.214) or "Other" (multiSelect, and single choice from
 *    0.219; rows drawn as `[ ]` / `[✓]`). Its description is
 *    "Optionally, add details in notes (tab)." (0.214) or "Type your answer."
 *    (0.219).
 *
 *  traecli 0.219.0 (real captures, issue #5253) changed the sync panel chrome:
 *
 *   ❯ 1. 1 day (Recommended)  Short-lived validity
 *     2. 3 days               Multi-round testing
 *     3. Other                Type your answer.
 *   type to answer  |  tab add notes  |  enter submit answer  |  esc interrupt
 *
 *  - The options-focused footer gains the `type to answer` hint (multiSelect
 *    also keeps `space toggle` first). The classic Tab notes field still exists
 *    with the same rules, and its footer gains `type to answer` too.
 *  - Focusing the "Other" row (Up/Down wrap or its digit) turns that row into an
 *    inline editor: the "Other" title/description disappear and the row reads
 *    `❯ N. Type your answer` (empty placeholder) or `❯ N. <typed text>`, with
 *    wrapped continuation lines aligned at the text column. The footer becomes
 *    `type to answer  |  tab or esc clear answer  |  enter submit answer`.
 *    Typing/pasting goes straight into this field (no Tab); Tab/Esc clear the
 *    answer and return to the closed "Other  Type your answer." row form. The
 *    parser models this as `notesOpen` + `otherInline`, canonicalising the
 *    option to the same identity as the closed row so the card signature stays
 *    stable across focus states.
 *
 *  - Tab opens a notes field under the options (rule, `❯ <text>` or the dim
 *    placeholder `❯ Add notes`, rule) and the footer becomes
 *    `tab or esc clear notes  |  enter submit answer`. Text typed or PASTED
 *    while the options have focus goes into that field — which is how a Lark
 *    message pasted by the worker became a note, and its Enter submitted the
 *    highlighted (recommended) option as the answer.
 *  - A digit picks that option: on a single-choice question it is selected and
 *    submitted at once (moving to the next question, or submitting the batch
 *    on the last one, whose footer says `enter submit all`); on a multiSelect
 *    question it toggles the box and moves the pointer there. Up/Down wrap.
 *  - The footer wraps onto a second row on a narrow pane; on a short one the
 *    notes row can be squeezed out between its two rules (reported as
 *    `notesText: undefined`).
 *  - Submitting the batch with questions left unanswered (Enter on the last
 *    question, e.g. a multiSelect one with nothing ticked) opens
 *    "Submit with unanswered questions?" (Proceed / Go back,
 *    `enter confirm  |  esc go back`) — recognised separately so input is
 *    held there too; it is never answered automatically.
 *
 * Matching is strict and bottom-anchored: the footer must be the last visible
 * row(s) and consist only of the observed hints, the header and the options
 * must sit right above it, and the options must end with TRAE's own
 * "None of the above"/"Other" row. A layout that differs simply does not
 * match (the old behaviour) — never a guess.
 */
import type { AskQuestion, AskResult } from '../core/ask-types.js';
import { stripAnsiScreenText } from './idle-detector.js';

const VIEWPORT_LINES = 60;
/** Header row → footer distance cap: question text + 5 options with wrapped
 *  descriptions + the notes field fit well inside. */
const MAX_PAGE_ROWS = 50;

const FOOTER_HINTS = new Set([
  'space toggle',
  'type to answer',
  'tab add notes',
  'tab or esc clear notes',
  'tab or esc clear answer',
  'enter submit answer',
  'enter submit all',
  '←/→ navigate questions',
  'pgup/pgdn change question',
  'esc interrupt',
]);
const HEADER = /^ {2}Question ([1-9]\d?)\/([1-9]\d?)(?: \((\d+) unanswered\))?$/;
const OPTION = /^ {2}([❯ ]) (?:\[([ ✓])\] )?([1-9])\. (\S.*)$/;
const RULE = /^ +─{3,}$/;
const DESCRIPTION_CONTINUATION = /^ {9,}\S/;
/** Wrapped line of the 0.219 inline Other input: aligned under the text
 *  start — column 7 without a checkbox (`  ❯ N. `), column 11 with one. */
const INLINE_CONTINUATION = /^ {7,}\S/;
const NOTES_ROW = /^ {2}❯ ?(.*)$/;
const OTHER_DESCRIPTION = /^(?:Optionally, add details in notes \(tab\)\.?|Type your answer\.?)$/;
/** Canonical description of the 0.219 Other row (the closed-row form). */
const OTHER_NEW_DESCRIPTION = 'Type your answer.';
/** 0.219 inline Other editor placeholder (the row itself, no trailing dot). */
const OTHER_INLINE_PLACEHOLDER = /^Type your answer(?: \(optional\))?$/;
const NOTES_PLACEHOLDER = 'Add notes';
/** Upstream also draws this hint while no option is selected (codex
 *  request_user_input notes_placeholder); it is a placeholder, not user text. */
const NOTES_PLACEHOLDER_ALT = 'Select an option to add notes';
function isNotesPlaceholder(text: string): boolean {
  return text === NOTES_PLACEHOLDER || text === NOTES_PLACEHOLDER_ALT;
}

export interface TraexQuestionOption {
  /** 1-based, the digit that picks it. */
  number: number;
  label: string;
  description: string;
  /** TRAE's own "None of the above" / "Other" row. */
  other: boolean;
  /** multiSelect only. */
  checked?: boolean;
}

export interface TraexQuestionPage {
  /** 0.216+ 的异步问题使用独立面板，按键与同步 Questions 页不同。 */
  delivery?: 'async';
  /** 1-based position in the batch (`Question 2/3`). */
  index: number;
  total: number;
  /** Omitted by TRAE when nothing is left unanswered. */
  unanswered?: number;
  prompt: string;
  multiSelect: boolean;
  options: TraexQuestionOption[];
  /** Option number under the `❯` pointer. */
  highlighted: number;
  /** The notes field has focus (footer `tab or esc clear notes`). */
  notesOpen: boolean;
  /** notesOpen only: '' for the empty placeholder, undefined when the row is
   *  not visible (squeezed out on a short pane). */
  notesText?: string;
  /** 0.219+ sync page: the "Other" row is itself an inline answer editor
   *  (footer `tab or esc clear answer`). It reuses notesOpen/notesText for
   *  the editable value, but there are no rules around the field and Tab/Esc
   *  clear the answer instead of closing a notes box. */
  otherInline?: boolean;
  /** Enter submits the whole batch (`enter submit all`). */
  submitAll: boolean;
}

/** Visible rows, ANSI and `\r` removed, trailing blank rows dropped, bottom
 *  VIEWPORT_LINES only. */
function visibleRows(screen: string): string[] {
  const rows = stripAnsiScreenText(screen ?? '').replace(/\r/g, '').split('\n').map(row => row.trimEnd());
  let end = rows.length;
  while (end > 0 && rows[end - 1] === '') end--;
  return rows.slice(Math.max(0, end - VIEWPORT_LINES), end);
}

/** 异步问题收起后只留下快捷键提示；要求其下仍有真正的主输入框。 */
export function traexPendingAsyncQuestionVisible(screen: string): boolean {
  return traexPendingAsyncQuestionCount(screen) !== undefined;
}

export function traexPendingAsyncQuestionCount(screen: string): number | undefined {
  if (!screen || parseTraexQuestionPage(screen)) return undefined;
  const rows = visibleRows(screen).map(row => row.trim());
  for (let i = rows.length - 3; i >= 0; i--) {
    const match = /^\? ([1-9]\d*) questions?$/.exec(rows[i]!);
    if (!match) continue;
    if (rows[i + 1] !== 'alt/⌥+↑ to answer' && rows[i + 1] !== 'shift+← to answer') continue;
    if (!rows.slice(i + 2).some(row => /^[›❯](?!\s*\d+\.)/.test(row))) continue;
    const count = Number(match[1]);
    return Number.isSafeInteger(count) ? count : undefined;
  }
  return undefined;
}

/** Async footers wrap at arbitrary cells on narrow panes. Compare their
 * non-whitespace payload so one- and two-row forms retain the same strict hints. */
function readTraexAsyncQuestionFooter(rows: string[]): { start: number; nextQuestion: boolean } | undefined {
  for (const count of [1, 2]) {
    if (rows.length < count) continue;
    const compact = rows.slice(rows.length - count).join('').replace(/\s+/g, '');
    const match = /^entersubmit\|ctrl\+\]skip\|alt\/⌥\+↓(mainprompt|prevquestion)(\|shift\+←nextquestion)?$/.exec(compact);
    if (match) return { start: rows.length - count, nextQuestion: match[2] !== undefined };
  }
  return undefined;
}

/** 来自 0.216.0 真机截图：异步页没有 Question i/n 标头，Other 自身就是输入框。 */
function parseTraexAsyncQuestionPage(screen: string): TraexQuestionPage | undefined {
  const rows = visibleRows(screen);
  const footer = readTraexAsyncQuestionFooter(rows);
  if (!footer) return undefined;
  let rule = -1;
  for (let i = footer.start - 1; i >= 0; i--) {
    if (/^─{3,}$/.test(rows[i]!)) { rule = i; break; }
  }
  if (rule < 0) return undefined;
  const body = rows.slice(rule + 1, footer.start);
  const optionRow = /^ {2}([›❯ ]) ([1-9]\d?)\. (\S.*)$/;
  const numberedOptionPrefix = /^ {2}[›❯ ] [1-9]\d?\.(?: |$)/;
  const groups: string[][] = [];
  for (const row of body) {
    if (!row.trim()) { if (groups.at(-1)?.length) groups.push([]); continue; }
    if (!groups.length) groups.push([]);
    groups.at(-1)!.push(row);
  }
  if (!groups.at(-1)?.length) groups.pop();
  if (groups.length < 2) return undefined;
  const widget = groups.pop()!;
  const promptRows = groups.flat();
  const indexRow = /^ {2}([1-9]\d*) of ([1-9]\d*)$/.exec(promptRows[0] ?? '');
  const index = indexRow ? Number(indexRow[1]) : 1;
  const total = indexRow ? Number(indexRow[2]) : 1;
  if (indexRow) promptRows.shift();
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index > total) return undefined;
  if (footer.nextQuestion && !indexRow) return undefined;
  if (!promptRows.length || promptRows.some(row => !/^ {2}\S/.test(row))) return undefined;
  if (!widget.some(row => optionRow.test(row))) {
    if (widget.some(row => !/^ {2}\S/.test(row) || numberedOptionPrefix.test(row))) return undefined;
    const text = widget.map(row => row.trim()).join(' ');
    return { delivery: 'async', index, total, prompt: promptRows.map(row => row.trim()).join(' '),
      multiSelect: false, options: [{ number: 1, label: 'Other', description: '', other: true }],
      highlighted: 1, notesOpen: true, notesText: text === 'Type your answer' ? '' : text, submitAll: false };
  }
  const options: TraexQuestionOption[] = [];
  let highlighted = 0;
  for (const row of widget) {
    if (!row.trim()) continue;
    const match = optionRow.exec(row);
    if (!match) {
      if (options.length && /^ {7,}\S/.test(row)) { options.at(-1)!.label += ` ${row.trim()}`; continue; }
      return undefined;
    }
    if (Number(match[2]) !== options.length + 1) return undefined;
    if (match[1] !== ' ') {
      if (highlighted) return undefined;
      highlighted = Number(match[2]);
    }
    options.push({ number: Number(match[2]), label: match[3]!, description: '', other: false });
  }
  if (options.length < 2 || !highlighted) return undefined;
  const other = options.at(-1)!;
  const notesText = other.label === 'Other' ? '' : other.label;
  if (notesText && highlighted !== other.number) return undefined;
  other.label = 'Other';
  other.other = true;
  return { delivery: 'async', index, total,
    prompt: promptRows.map(row => row.trim()).join(' '), multiSelect: false, options, highlighted,
    notesOpen: highlighted === other.number, notesText, submitAll: false };
}

/** A footer row's hints, or undefined when the row is not made of known
 *  hints only (`  |  ` separated, as TRAE draws them). */
function footerHints(row: string): string[] | undefined {
  if (!row.startsWith('  ') || row.startsWith('   ')) return undefined;
  const hints = row.trim().split(/ {2}\| {2}/);
  return hints.every(hint => FOOTER_HINTS.has(hint)) ? hints : undefined;
}

/** The trailing footer rows (one, or two when the pane is narrow). */
function readFooter(rows: string[]): { start: number; hints: Set<string> } | undefined {
  let start = rows.length;
  const hints: string[] = [];
  while (start > 0 && rows.length - start < 2) {
    const row = footerHints(rows[start - 1]!);
    if (!row) break;
    hints.unshift(...row);
    start--;
  }
  if (start === rows.length) return undefined;
  const set = new Set(hints);
  if (set.size !== hints.length) return undefined;
  return { start, hints: set };
}

/** Parse the question page at the bottom of `screen`; undefined when the
 *  screen does not end with one. */
export function parseTraexQuestionPage(screen: string): TraexQuestionPage | undefined {
  if (!screen) return undefined;
  const asyncPage = parseTraexAsyncQuestionPage(screen);
  if (asyncPage) return asyncPage;
  const rows = visibleRows(screen);
  const footer = readFooter(rows);
  if (!footer) return undefined;
  const { hints } = footer;
  const submitAll = hints.has('enter submit all');
  if (submitAll === hints.has('enter submit answer')) return undefined;
  const notesOpen = hints.has('tab or esc clear notes');
  const inlineOther = hints.has('tab or esc clear answer');
  const addNotesHint = hints.has('tab add notes');
  // The classic notes-open and options-focused footers are mutually exclusive.
  if (notesOpen && addNotesHint) return undefined;
  // 0.219's inline Other editor carries its own "clear answer" hint.
  if (inlineOther && (notesOpen || addNotesHint)) return undefined;

  let headerAt = -1;
  for (let i = footer.start - 1; i >= 0 && footer.start - i <= MAX_PAGE_ROWS; i--) {
    if (HEADER.test(rows[i]!)) { headerAt = i; break; }
  }
  if (headerAt < 0) return undefined;
  const header = HEADER.exec(rows[headerAt]!)!;
  const index = Number(header[1]);
  const total = Number(header[2]);
  if (index > total) return undefined;
  let unanswered: number | undefined;
  if (header[3] !== undefined) {
    unanswered = Number(header[3]);
    if (!Number.isSafeInteger(unanswered) || unanswered < 1 || unanswered > total) return undefined;
  }

  const promptLines: string[] = [];
  const options: TraexQuestionOption[] = [];
  let highlighted = 0;
  let checkboxes: boolean | undefined;
  let lastOptionAt = -1;
  let i = headerAt + 1;
  // Question text: everything up to the first option row.
  for (; i < footer.start; i++) {
    const row = rows[i]!;
    if (OPTION.test(row)) break;
    if (row === '') continue;
    if (!/^ {2}\S/.test(row)) return undefined;
    promptLines.push(row.trim());
  }
  // Options, each optionally followed by wrapped description rows.
  for (; i < footer.start; i++) {
    const row = rows[i]!;
    const option = OPTION.exec(row);
    if (option) {
      const [, pointer, box, digit, rest] = option;
      const number = Number(digit);
      if (number !== options.length + 1) return undefined;
      const hasBox = box !== undefined;
      if (checkboxes === undefined) checkboxes = hasBox;
      else if (checkboxes !== hasBox) return undefined;
      const split = /^(.*?\S)(?: {2,}(\S.*))?$/.exec(rest!);
      if (!split) return undefined;
      const label = split[1]!;
      const description = split[2] ?? '';
      if (pointer === '❯') {
        if (highlighted) return undefined;
        highlighted = number;
      }
      options.push({
        number, label, description, other: false,
        ...(hasBox ? { checked: box === '✓' } : {}),
      });
      lastOptionAt = i;
      continue;
    }
    if (row === '') continue;
    // A wrapped description row sits in the description column, right of the
    // labels (which start at column 7, or 11 behind a checkbox). Measured in
    // leading spaces only, so wide (CJK) labels need no cell-width table.
    if (options.length && DESCRIPTION_CONTINUATION.test(row) && options[options.length - 1]!.description) {
      const last = options[options.length - 1]!;
      last.description = `${last.description} ${row.trim()}`;
      continue;
    }
    break;
  }
  if (options.length < 2 || !highlighted || promptLines.length === 0) return undefined;
  const other = options[options.length - 1]!;
  const multiSelect = checkboxes === true;

  // 0.219 renders the TRAE-added last row as an inline answer editor while it
  // is focused: `❯ N. Type your answer` / `❯ N. <typed text>` (the "Other"
  // title and its description column disappear) with the clear-answer footer.
  // Reconstruct its full value from the raw rows (the generic label/
  // description split cannot know about the wrapping) and canonicalize the
  // option to the same identity the closed "Other  Type your answer." page has,
  // so the card signature stays stable across pointer/focus states.
  let inlineText: string | undefined;
  if (inlineOther) {
    if (highlighted !== other.number || lastOptionAt < 0) return undefined;
    const rawLast = OPTION.exec(rows[lastOptionAt]!)!;
    const parts = [rawLast[4]!];
    for (let j = lastOptionAt + 1; j < footer.start; j++) {
      const row = rows[j]!;
      if (row === '') continue;
      if (!INLINE_CONTINUATION.test(row)) return undefined;
      parts.push(row.trim());
    }
    inlineText = parts.join(' ').trim();
    other.label = 'Other';
    other.description = OTHER_NEW_DESCRIPTION;
  } else {
    // 0.214 single choice calls it "None of the above"; 0.219 renamed it to
    // "Other" for single choice too. Multi-select always used "Other".
    const labelOk = multiSelect
      ? other.label === 'Other'
      : other.label === 'Other' || other.label === 'None of the above';
    if (!labelOk || !OTHER_DESCRIPTION.test(other.description)) return undefined;
  }
  other.other = true;
  // The notes/inline footer drops `space toggle`; with the options focused it
  // is there exactly when the rows carry checkboxes.
  const inputOpen = notesOpen || inlineOther;
  if (inputOpen ? hints.has('space toggle') : multiSelect !== hints.has('space toggle')) return undefined;

  // Below the options: nothing (notes closed / inline editor), or the classic
  // notes field between two rules.
  const tail = rows.slice(i, footer.start).filter(row => row !== '');
  let notesText: string | undefined;
  if (inlineOther) {
    notesText = OTHER_INLINE_PLACEHOLDER.test(inlineText!) ? '' : inlineText;
  } else if (!notesOpen) {
    if (tail.length) return undefined;
  } else {
    if (tail.length < 2 || !RULE.test(tail[0]!) || !RULE.test(tail[tail.length - 1]!)) return undefined;
    const inner = tail.slice(1, -1);
    if (inner.length) {
      const first = NOTES_ROW.exec(inner[0]!);
      if (!first || inner.slice(1).some(row => !/^ {2}\S|^ {4}/.test(row) || RULE.test(row))) return undefined;
      const text = [first[1]!, ...inner.slice(1).map(row => row.trim())].join('\n').trim();
      notesText = isNotesPlaceholder(text) ? '' : text;
    }
  }

  return {
    index,
    total,
    ...(unanswered !== undefined ? { unanswered } : {}),
    prompt: promptLines.join(' '),
    multiSelect,
    options,
    highlighted,
    notesOpen: inputOpen,
    ...(inputOpen && notesText !== undefined ? { notesText } : {}),
    ...(inlineOther ? { otherInline: true as const } : {}),
    submitAll,
  };
}

/** A screen row as the worker's display snapshots render it: box-drawing
 *  characters blanked, runs of spaces collapsed (TerminalRenderer's default
 *  cleanup), trimmed. Exact captures normalize to the same text. */
function normalizedRow(row: string): string {
  return row.replace(/[─━│┌┐└┘├┤┬┴┼╭╮╯╰]/g, ' ').replace(/ {2,}/g, ' ').trim();
}

/** Visible non-empty rows, normalized (see normalizedRow). */
function normalizedRows(screen: string): string[] {
  return visibleRows(screen).map(normalizedRow).filter(Boolean);
}

const LOOSE_HEADER = /^Question ([1-9]\d?)\/([1-9]\d?)(?: \((\d+) unanswered\))?$/;
const LOOSE_OPTION = /^(?:❯ )?(?:\[[ ✓]\] )?([1-9])\. (\S.*)$/;

/** The question page by its fixed chrome only, on an exact capture or a
 *  normalized display snapshot (where the label / description columns are
 *  gone): the footer as the last row(s), a `Question N/M` header above it and
 *  numbered options ending with TRAE's own "None of the above" / "Other" row.
 *  Decides whether input is held — never what a card offers. */
function looseQuestionPageVisible(rows: string[]): boolean {
  let footerAt = rows.length;
  const hints: string[] = [];
  while (footerAt > 0 && rows.length - footerAt < 2) {
    const row = rows[footerAt - 1]!.split(' | ');
    if (!row.every(hint => FOOTER_HINTS.has(hint))) break;
    hints.unshift(...row);
    footerAt--;
  }
  if (footerAt === rows.length) return false;
  const set = new Set(hints);
  if (set.size !== hints.length) return false;
  if (set.has('enter submit all') === set.has('enter submit answer')) return false;
  // The two tab states are mutually exclusive; neither hint is present on the
  // 0.219 Other-focused row form (its footer only offers `type to answer`).
  if (set.has('tab or esc clear notes') && set.has('tab add notes')) return false;
  if (set.has('tab or esc clear answer') && (set.has('tab or esc clear notes') || set.has('tab add notes'))) return false;
  let headerAt = -1;
  for (let i = footerAt - 1; i >= 0 && footerAt - i <= MAX_PAGE_ROWS; i--) {
    if (LOOSE_HEADER.test(rows[i]!)) { headerAt = i; break; }
  }
  if (headerAt < 0) return false;
  const headerMatch = LOOSE_HEADER.exec(rows[headerAt]!)!;
  const index = Number(headerMatch[1]);
  const total = Number(headerMatch[2]);
  if (index > total) return false;
  if (headerMatch[3] !== undefined) {
    const unanswered = Number(headerMatch[3]);
    if (!Number.isSafeInteger(unanswered) || unanswered < 1 || unanswered > total) return false;
  }
  const body = rows.slice(headerAt + 1, footerAt);
  const numbers: number[] = [];
  let firstOption = -1;
  let lastOption = -1;
  body.forEach((row, idx) => {
    const option = LOOSE_OPTION.exec(row);
    if (option) {
      if (firstOption < 0) firstOption = idx;
      numbers.push(Number(option[1]));
      lastOption = idx;
    }
  });
  if (firstOption <= 0 || numbers.length < 2 || numbers.some((number, idx) => number !== idx + 1)) return false;
  const other = LOOSE_OPTION.exec(body[lastOption]!)![2]!;
  const tail = [other, ...body.slice(lastOption + 1)].join(' ');
  // Closed row form: TRAE's own last row carries either the 0.214 notes
  // description or the 0.219 "Type your answer." description.
  if (/^(?:None of the above|Other) (?:Optionally, add details in notes|Type your answer)/.test(tail)) return true;
  // 0.219 inline Other editor: the last numbered row is the placeholder or
  // the typed value, and the footer offers "clear answer".
  if (set.has('tab or esc clear answer')) return true;
  return false;
}

function looseConfirmPageVisible(rows: string[]): boolean {
  const tail = rows.slice(-5);
  return tail.length === 5
    && tail[0] === 'Submit with unanswered questions?'
    && /^\d+ unanswered questions?$/.test(tail[1]!)
    && /^(?:❯ )?1\. Proceed Submit with \d+ unanswered questions?\.$/.test(tail[2]!)
    && /^(?:❯ )?2\. Go back Return to the first unanswered question\.$/.test(tail[3]!)
    && tail[4] === 'enter confirm | esc go back';
}

/** "Submit with unanswered questions?" — the confirmation a multiSelect
 *  Enter with nothing ticked opens. Enter there submits the batch. */
export function isTraexQuestionConfirmPage(screen: string): boolean {
  return !!screen && looseConfirmPageVisible(normalizedRows(screen));
}

/** Any page of TRAE's question flow, on an exact capture or a normalized
 *  display snapshot: typed or pasted text must not reach it. */
export function traexQuestionFlowVisible(screen: string): boolean {
  if (!screen) return false;
  if (parseTraexAsyncQuestionPage(screen)) return true;
  if (readTraexAsyncQuestionFooter(visibleRows(screen))) return true;
  const rows = normalizedRows(screen);
  return looseQuestionPageVisible(rows) || looseConfirmPageVisible(rows);
}

/** Identity of a question (not of its pointer / ticks / notes): a card
 *  belongs to exactly this question of this batch. */
export function traexQuestionSignature(page: TraexQuestionPage): string {
  return JSON.stringify([
    page.delivery ?? 'sync',
    page.index, page.total, page.multiSelect, page.prompt,
    page.options.map(option => [option.label, option.description]),
  ]);
}

/** Pointer, ticks and notes: what one key changes on the same question. */
export function traexQuestionState(page: TraexQuestionPage): string {
  return JSON.stringify([
    page.highlighted, page.notesOpen, page.otherInline === true, page.notesText ?? null,
    page.options.map(option => option.checked ?? null),
  ]);
}

/** The card question for one page. Option keys are the digits TRAE shows;
 *  its own "None of the above"/"Other" row becomes the card's custom answer. */
export function traexQuestionAskQuestion(page: TraexQuestionPage): AskQuestion {
  const prompt = page.total > 1 ? `(${page.index}/${page.total}) ${page.prompt}` : page.prompt;
  return {
    prompt,
    multiSelect: page.multiSelect,
    ...(page.options.every(option => option.other) ? { inputMode: 'text' as const } : {}),
    options: page.options.filter(option => !option.other).map(option => ({
      key: String(option.number),
      label: option.label,
      ...(option.description ? { description: option.description } : {}),
    })),
  };
}

export type TraexQuestionAnswer =
  /** `note`: text the user wrote next to these options on the card; it goes into TRAE's own
   *  notes field for them (TRAE then answers `[label, "user_note: …"]`). */
  | { kind: 'options'; numbers: number[]; note?: string }
  | { kind: 'custom'; text: string };

/** Longest custom answer typed into the notes field (the card itself caps a
 *  custom answer at 1000 characters). */
export const TRAEX_QUESTION_CUSTOM_MAX_LENGTH = 1000;

/** Strip unpaired UTF-16 surrogates so UTF-8 PTY encoding never emits U+FFFD
 *  and breaks post-paste verification. */
function stripLoneSurrogates(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += value[i]!;
  }
  return out;
}

/** Truncate to at most `maxUnits` UTF-16 code units without splitting a
 *  surrogate pair at the boundary. */
function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  if (end > 0) {
    const last = value.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
  }
  return value.slice(0, end);
}

/** Text that may be pasted into the notes field: no control or BiDi override
 *  characters (an ESC could end the bracketed paste early and turn the rest
 *  into keys), line/paragraph breaks folded into spaces (the field is one
 *  logical line), surrogate-safe truncation, and idempotently trimmed. */
export function sanitizeTraexQuestionNote(text: string): string {
  if (typeof text !== 'string') return '';
  const cleaned = stripLoneSurrogates(
    text
      .replace(/\r\n?|\n|[\u2028\u2029]/g, ' ')
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ''),
  )
    .replace(/ {2,}/g, ' ')
    .trim();
  return truncateUtf16Safe(cleaned, TRAEX_QUESTION_CUSTOM_MAX_LENGTH).trimEnd();
}

function hasValidOtherTail(page: TraexQuestionPage): boolean {
  return page.options.length > 0 && page.options[page.options.length - 1]!.other === true;
}

function isValidRealOptionNumber(page: TraexQuestionPage, n: number, other: number): boolean {
  return Number.isInteger(n) && n >= 1 && n < other
    && page.options.some(option => !option.other && option.number === n);
}

function areValidMultiOptionNumbers(page: TraexQuestionPage, numbers: number[], other: number): boolean {
  if (numbers.length === 0) return false;
  const seen = new Set<number>();
  for (const n of numbers) {
    if (!isValidRealOptionNumber(page, n, other) || seen.has(n)) return false;
    seen.add(n);
  }
  return true;
}

function isSanitizedNoteText(text: string): boolean {
  return typeof text === 'string' && text.length > 0 && text === sanitizeTraexQuestionNote(text);
}

function usesSyncClassicNotesForCustom(page: TraexQuestionPage): boolean {
  if (page.delivery === 'async') return false;
  if (page.notesOpen && !page.otherInline) return true;
  const last = page.options.at(-1);
  return !!last?.other && last.description !== OTHER_NEW_DESCRIPTION;
}

function isCustomPlaceholderCollision(page: TraexQuestionPage, text: string): boolean {
  if (page.delivery === 'async') return text === asyncQuestionPlaceholder(page);
  if (page.otherInline) return OTHER_INLINE_PLACEHOLDER.test(text);
  if (isSyncInlinePlaceholder(page, text)) return true;
  return usesSyncClassicNotesForCustom(page) && isNotesPlaceholder(text);
}

function isPastePlaceholderCollision(page: TraexQuestionPage, text: string): boolean {
  if (page.delivery === 'async') return text === asyncQuestionPlaceholder(page);
  if (page.otherInline) return OTHER_INLINE_PLACEHOLDER.test(text);
  return isNotesPlaceholder(text);
}

/** Map a card result for `page` to what to enter; a string is the reason it
 *  cannot be entered. */
export function traexQuestionAnswerFromAsk(page: TraexQuestionPage, result: AskResult): TraexQuestionAnswer | string {
  if (result.kind !== 'answered') return `not answered (${result.kind})`;
  const selected = result.answers?.[0] ?? [];
  const custom = result.customAnswers?.[0]?.trim()
    || (selected.length === 0 ? result.comment?.trim() : '')
    || '';
  if (custom) {
    const text = sanitizeTraexQuestionNote(custom);
    if (!text) return 'empty custom answer';
    if (isCustomPlaceholderCollision(page, text)) return 'answer is indistinguishable from the native placeholder';
    return { kind: 'custom', text };
  }
  const real = page.options.filter(option => !option.other);
  const numbers: number[] = [];
  for (const key of selected) {
    const option = real.find(candidate => String(candidate.number) === key);
    if (!option || numbers.includes(option.number)) return 'answer does not match the question';
    numbers.push(option.number);
  }
  if (numbers.length === 0) return 'no option selected';
  if (!page.multiSelect && numbers.length !== 1) return 'more than one option for a single-choice question';
  const rawNote = result.notes?.[0];
  const rawNoteTrimmed = typeof rawNote === 'string' ? rawNote.trim() : '';
  const note = sanitizeTraexQuestionNote(rawNote ?? '');
  if (rawNoteTrimmed && !note) return 'empty note';
  if (note && page.delivery === 'async') return 'async option answers cannot carry notes';
  if (note && page.delivery !== 'async' && isNotesPlaceholder(note)) {
    return 'note is indistinguishable from the native placeholder';
  }
  return { kind: 'options', numbers: numbers.sort((a, b) => a - b), ...(note ? { note } : {}) };
}

export type TraexQuestionStep =
  | { kind: 'key'; key: string; final: boolean }
  | { kind: 'paste'; text: string }
  | { kind: 'fail'; reason: string };

/** The visible notes hold exactly `text` (the field wraps long text). */
function notesHold(notes: string, text: string): boolean {
  const squash = (value: string) => value.replace(/\s+/g, '');
  return squash(notes) === squash(text);
}

/** Up/Down towards `target` on the shortest way round (the list wraps). */
function moveTowards(page: TraexQuestionPage, target: number): TraexQuestionStep {
  if (page.delivery === 'async') return { kind: 'key', key: page.highlighted < target ? 'Down' : 'Up', final: false };
  const count = page.options.length;
  const down = (target - page.highlighted + count) % count;
  const up = (page.highlighted - target + count) % count;
  return { kind: 'key', key: down <= up ? 'Down' : 'Up', final: false };
}

/** Whether the last key step moved the pointer onto TRAE's own Other row, which
 *  is what opens the 0.219 inline editor. The bridge uses this to attribute an
 *  observed closed -> inline transition to its own navigation: a human opening
 *  Other after an unrelated option digit must stay unowned. */
export function stepOpensInlineOther(step: TraexQuestionStep, before: TraexQuestionPage): boolean {
  if (
    step.kind !== 'key'
    || before.delivery === 'async'
    || before.notesOpen
    || before.otherInline
    || before.options.length < 2
    || !before.options[before.options.length - 1]!.other
    || !Number.isInteger(before.highlighted)
    || before.highlighted < 1
    || before.highlighted > before.options.length
  ) {
    return false;
  }
  const other = before.options[before.options.length - 1]!.number;
  const count = before.options.length;
  if (/^[1-9]$/.test(step.key)) return Number(step.key) === other;
  if (step.key === 'Tab') return before.highlighted === other;
  if (step.key === 'Up') return (before.highlighted === 1 ? count : before.highlighted - 1) === other;
  if (step.key === 'Down') return (before.highlighted === count ? 1 : before.highlighted + 1) === other;
  return false;
}

/** Plain captures cannot distinguish these native placeholders from the same
 * typed text, including immediately before Enter. Callers must fail closed. */
function asyncQuestionPlaceholder(page: TraexQuestionPage): string | undefined {
  if (page.delivery !== 'async') return undefined;
  if (page.options.every(option => option.other)) return 'Type your answer';
  return page.options.at(-1)?.other ? 'Other' : undefined;
}

/** 0.219 sync pages describe their own last row as "Type your answer." in the
 *  closed form; once focused the inline editor shows the same words without
 *  the dot as its placeholder, and some layouts add an "(optional)" suffix.
 *  A custom answer equal to either placeholder is indistinguishable from an
 *  empty field in a plain capture, so callers must fail closed. */
function isSyncInlinePlaceholder(page: TraexQuestionPage, text: string): boolean {
  if (page.delivery === 'async') return false;
  const last = page.options.at(-1);
  return !!last?.other && last.description === OTHER_NEW_DESCRIPTION
    && OTHER_INLINE_PLACEHOLDER.test(text);
}

/**
 * The next single input that moves `page` towards `answer`, decided from the
 * page as it is on screen now (the caller re-captures before every step).
 * Never touches notes someone else typed, never clears anything.
 */
export function nextTraexQuestionStep(
  page: TraexQuestionPage,
  answer: TraexQuestionAnswer,
  context: {
    /** The inline Other editor was opened by THIS answer's own navigation
     *  (closed -> inline), so a normalized-empty value is the native
     *  placeholder. When false/unknown an inline that normalizes to '' may be
     *  a human who typed the placeholder words and must not be cleared/pasted. */
    inlineOwned?: boolean;
  } = {},
): TraexQuestionStep {
  if (!hasValidOtherTail(page)) return { kind: 'fail', reason: 'invalid question page' };
  const otherOption = page.options[page.options.length - 1]!;
  const other = otherOption.number;
  if (page.delivery === 'async') {
    if (answer.kind === 'options') {
      if (answer.note) return { kind: 'fail', reason: 'async option answers cannot carry notes' };
      const [number] = answer.numbers;
      if (answer.numbers.length !== 1 || !isValidRealOptionNumber(page, number!, other)) {
        return { kind: 'fail', reason: 'invalid option' };
      }
      if (page.notesText) return { kind: 'fail', reason: 'the notes field contains other text' };
      return page.highlighted === number ? { kind: 'key', key: 'Enter', final: true } : moveTowards(page, number!);
    }
    if (!isSanitizedNoteText(answer.text)) return { kind: 'fail', reason: 'invalid custom answer' };
    if (isCustomPlaceholderCollision(page, answer.text)) {
      return { kind: 'fail', reason: 'answer is indistinguishable from the native placeholder' };
    }
    if (page.highlighted !== other) return moveTowards(page, other);
    if (page.notesText && !notesHold(page.notesText, answer.text)) return { kind: 'fail', reason: 'the notes field contains other text' };
    return page.notesText ? { kind: 'key', key: 'Enter', final: true } : { kind: 'paste', text: answer.text };
  }
  if (answer.kind === 'options' && answer.note) return optionsWithNoteStep(page, answer.numbers, answer.note, other);
  if (answer.kind === 'options') {
    if (page.notesOpen) return { kind: 'fail', reason: 'the notes field is open' };
    if (!page.multiSelect) {
      const [number] = answer.numbers;
      if (answer.numbers.length !== 1 || !isValidRealOptionNumber(page, number!, other)) {
        return { kind: 'fail', reason: 'invalid option' };
      }
      // One digit selects and submits the option.
      return { kind: 'key', key: String(number), final: true };
    }
    if (!areValidMultiOptionNumbers(page, answer.numbers, other)) return { kind: 'fail', reason: 'invalid option' };
    const wanted = new Set(answer.numbers);
    for (const option of page.options) {
      if ((option.checked === true) !== wanted.has(option.number)) {
        return { kind: 'key', key: String(option.number), final: false };
      }
    }
    return { kind: 'key', key: 'Enter', final: true };
  }
  // Custom answer: "None of the above" / "Other" with the text as its note.
  if (!isSanitizedNoteText(answer.text)) return { kind: 'fail', reason: 'invalid custom answer' };
  if (isCustomPlaceholderCollision(page, answer.text)) {
    return { kind: 'fail', reason: 'answer is indistinguishable from the native placeholder' };
  }
  const strayChecked = page.multiSelect && page.options.some(option => !option.other && option.checked === true);
  // An inline value normalized to '' is ambiguous in a plain capture: it is the
  // native dimmed placeholder OR a human who typed "Type your answer". Unless
  // this answer itself navigated into the editor (so it knows the field was
  // empty), do not Tab-clear it for the stray-tick recovery nor paste into it.
  if (page.otherInline && page.notesText === '' && context.inlineOwned !== true) {
    return { kind: 'fail', reason: 'the inline Other field may contain text typed by the user' };
  }
  if (page.otherInline) {
    // The inline Other editor is open. A custom-only answer must not also carry
    // ticks left on real options, and digits would type into this field rather
    // than untick them. Exit an empty editor first; the closed-form reconcile
    // below unticks the options. Never clear a non-empty field that may hold
    // someone else's text.
    if (strayChecked) {
      if (page.notesText !== '') return { kind: 'fail', reason: 'the inline Other field already holds other text' };
      return { kind: 'key', key: 'Tab', final: false };
    }
  } else if (page.multiSelect && !page.notesOpen) {
    for (const option of page.options) {
      if (!option.other && option.checked) return { kind: 'key', key: String(option.number), final: false };
    }
    if (!otherOption.checked) return { kind: 'key', key: String(other), final: false };
  } else if (page.multiSelect && page.notesOpen) {
    // In classic multiSelect notes mode, fail closed when Other itself is not
    // checked (submitting would either open the unanswered confirmation or drop
    // the custom option). Existing checked real options are tolerated here to
    // preserve compatibility with real 0.214 captures where notes were opened
    // on Other alongside an existing selection.
    if (otherOption.checked !== true) {
      return { kind: 'fail', reason: 'the selected options do not match the answer' };
    }
  }
  if (!page.notesOpen) {
    if (page.highlighted !== other) return moveTowards(page, other);
    return { kind: 'key', key: 'Tab', final: false };
  }
  if (page.highlighted !== other) return { kind: 'fail', reason: 'the notes field belongs to another option' };
  if (page.notesText === undefined) return { kind: 'fail', reason: 'the notes field is not visible' };
  if (page.notesText === '') return { kind: 'paste', text: answer.text };
  if (notesHold(page.notesText, answer.text)) return { kind: 'key', key: 'Enter', final: true };
  return { kind: 'fail', reason: 'the notes field already holds other text' };
}

/** Options plus a note: set the options without submitting (a single choice is reached with
 *  Up/Down, since its digit would submit at once; boxes are toggled by digit), open the notes
 *  field with Tab, paste the note, then Enter submits the option(s) together with the note. */
function optionsWithNoteStep(page: TraexQuestionPage, numbers: number[], note: string, other: number): TraexQuestionStep {
  // 0.219's inline Other editor reuses notesOpen but is NOT the classic notes
  // field for a real option: pasting here would turn the note into a second
  // Other answer. Recovering would require leaving the editor (Tab toggles it
  // back to the closed Other row) and then moving to a real option before
  // opening classic notes; that is a fragile, human-intervened overlap, so fail
  // closed and let the bridge report the page changed instead of guessing.
  if (page.otherInline) {
    return { kind: 'fail', reason: 'the inline Other editor is open; answer the option note from the option row' };
  }
  if (!isSanitizedNoteText(note)) return { kind: 'fail', reason: 'invalid note' };
  if (isNotesPlaceholder(note)) return { kind: 'fail', reason: 'note is indistinguishable from the native placeholder' };
  if (!page.multiSelect) {
    const [number] = numbers;
    if (numbers.length !== 1 || !isValidRealOptionNumber(page, number!, other)) {
      return { kind: 'fail', reason: 'invalid option' };
    }
    if (!page.notesOpen) {
      if (page.highlighted !== number) return moveTowards(page, number!);
      return { kind: 'key', key: 'Tab', final: false };
    }
    if (page.highlighted !== number) return { kind: 'fail', reason: 'the notes field belongs to another option' };
  } else {
    if (!areValidMultiOptionNumbers(page, numbers, other)) return { kind: 'fail', reason: 'invalid option' };
    const wanted = new Set(numbers);
    if (!page.notesOpen) {
      for (const option of page.options) {
        if ((option.checked === true) !== wanted.has(option.number)) return { kind: 'key', key: String(option.number), final: false };
      }
      return { kind: 'key', key: 'Tab', final: false };
    }
    const checked = page.options.filter(option => option.checked === true);
    if (checked.length !== numbers.length || checked.some(option => !wanted.has(option.number))) {
      return { kind: 'fail', reason: 'the selected options do not match the answer' };
    }
  }
  if (page.notesText === undefined) return { kind: 'fail', reason: 'the notes field is not visible' };
  if (page.notesText === '') return { kind: 'paste', text: note };
  if (notesHold(page.notesText, note)) return { kind: 'key', key: 'Enter', final: true };
  return { kind: 'fail', reason: 'the notes field already holds other text' };
}

/** Defence in depth for the writer: the only inputs an answer may send on
 *  this page. Digits pick an existing option and Up/Down/Tab move inside the
 *  page — all only while the options have focus (with the notes field open a
 *  digit would become note text); a paste only into the empty notes field;
 *  Enter submits. */
export function traexQuestionStepAllowed(page: TraexQuestionPage, step: TraexQuestionStep): boolean {
  if (step.kind === 'fail' || !hasValidOtherTail(page)) return false;
  if (step.kind === 'paste') {
    return page.notesOpen
      && page.notesText === ''
      && isSanitizedNoteText(step.text)
      && !isPastePlaceholderCollision(page, step.text);
  }
  const { key } = step;
  if (page.delivery === 'async') {
    if (key === 'Enter') return page.highlighted < page.options.length || !!page.notesText;
    return (key === 'Up' || key === 'Down') && !page.notesText;
  }
  if (key === 'Enter') return true;
  if (page.notesOpen) {
    // In the 0.219 inline Other editor Tab exits/clears the field (the planner
    // uses it to leave an empty editor before reconciling ticks / opening the
    // classic notes field). Classic notes keep Tab blocked here, and a non-empty
    // or unreadable inline editor must never be cleared by Tab.
    return page.otherInline === true && key === 'Tab' && page.notesText === '';
  }
  if (key === 'Up' || key === 'Down' || key === 'Tab') return true;
  return /^[1-9]$/.test(key) && Number(key) <= page.options.length;
}
