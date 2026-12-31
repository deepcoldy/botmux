import { stripAnsiScreenText } from '../../utils/idle-detector.js';
import { composerTextKey } from '../../utils/composer-text-key.js';
import { nativeSessionRenameCommandMatches } from '../../utils/session-rename-text.js';
import { traexQuestionFlowVisible } from '../../utils/traex-question-page.js';
import { detectCodexChoiceModal } from '../../utils/codex-choice-modal.js';
import type { ScreenRow } from '../../utils/terminal-cells.js';
import type { SessionRenameSurface } from './types.js';

/**
 * TraeX 0.209.x busy evidence from a FULL authoritative viewport.
 *
 * 0.209 replaced the braille spinner with geometric glyphs and moved the
 * interrupt hint into the status parentheses, mid-line. Viewports rendered
 * from a recorded traecli 0.209.1 session:
 *
 *   ◆ 好
 *   ✧ Working… (3s • ↓ 9 tokens • esc to interrupt)     ← status row
 *   ─────────────────────────────────────────────        ← composer top rule
 *   ❯ Summarize recent commits                          ← composer
 *     model · Context 99% left · /tmp/w                 ← status bar
 *
 * and once the turn settles the status row becomes "  Worked for 3s • …".
 * None of busyPattern's braille / line-anchored arms match that, so 0.209 had
 * no viewport busy evidence at all.
 *
 * Why rows, not a regex over busyProbeRegion(): `◆` is also the transcript
 * bullet, and replies or composer drafts can quote a complete status line or
 * even a whole footer. The only thing an example cannot fake is GEOMETRY —
 * the live status row and the composer's first row are the only rows of
 * that shape at COLUMN 0, two rows apart. That
 * needs the whole viewport: busyProbeRegion() keeps only its tail, which a
 * long draft fills, dropping the real composer row.
 */

const GLYPH_FRAMES = '⋄◇◆✦◈❖✧';

export const TRAEX_SPINNER_FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';

/** Compiled-in native activity labels. Kept beside the screen predicates so
 * status-panel automation uses exactly the same activity vocabulary. */
export const TRAEX_SPINNER_LABELS = [
  'Thinking longer…', 'Deep in thought…', 'Almost there…', 'Running command…',
  'Command in flight…', 'Chugging along…', 'Finishing up…', 'Executing…',
  'Hang tight…', 'Waiting for response…', 'Any second now…', 'Poking the model…',
  'On its way…', "Shh, it's thinking…", 'Thinking…', 'Reasoning through it…',
  'Mulling it over…', 'Pondering…', 'Working it out…', 'Piecing it together…',
  'Reviewing approval request', 'Working…', 'Working on it…',
  'Queued for capacity', 'Queued for next turn',
] as const;

/** A complete native progress row, independent of any surrounding composer.
 * Status panels do not have the live footer geometry used below. */
export const TRAEX_PROGRESS_PATTERN = new RegExp(
  `^[ \\t]*[${TRAEX_SPINNER_FRAMES}${GLYPH_FRAMES}][ \\t]+(?:${TRAEX_SPINNER_LABELS.filter(label => !label.startsWith('Queued')).join('|')})(?:…)?(?:[ \\t]*\\([^\\r\\n]*esc to interr?upt\\))?[ \\t]*$`,
  'i',
);

/** Native empty-composer suggestions from TraeX's string table. */
export const TRAEX_EMPTY_COMPOSER_HINTS = new Set([
  '',
  'Ask TRAE CLI to do anything',
  'Ask TraeCode CLI to do anything',
  'Explain this codebase',
  'Summarize recent commits',
  'Implement {feature}',
  'Find and fix a bug in @filename',
  'Write tests for @filename',
  'Improve documentation in @filename',
  'Run /review on my current changes',
  'Use /skills to list available skills',
  'Check recently modified functions for compatibility',
  'How many files have been modified?',
  'Will this algorithm scale well?',
]);

/** Column-0 status row: glyph, a spinner label starting with a capital
 *  letter ("Working…", "Shh, it's thinking…" — see TRAEX_SPINNER_LABELS),
 *  then parentheses that OPEN with the elapsed time ("1s",
 *  "1m 5s") and later carry the interrupt hint. Diff repaints have been seen
 *  spelling it "interupt". The label must start right after the glyph: a
 *  reply whose first line IS an example renders as "◆ ❖ Working… (…)". */
const STATUS_ROW = new RegExp(
  `^[${GLYPH_FRAMES}][ \\t][A-Z][^…()\\n]{0,40}…[ \\t]+`
  + `\\(\\d+[hms](?:[ \\t]+\\d+[hms])*[ \\t]+•[^)]{0,160}\\besc to interr?upt\\b[^)]{0,160}\\)[ \\t]*$`,
);

/** Composer's first row. Measured on a live 0.209.1 pane: only this row
 *  starts a prompt at column 0 — user turns render as "▍ …", reply
 *  continuations and composer-draft continuations are indented two columns,
 *  so a quoted "❯ …" never reaches column 0. */
const PROMPT_ROW = /^[›❯](?:[ \t]|$)/;
/** Native status cells can be cut off by a cwd wider than the pane. */
const TRUNCATED_STATUS_ROW = /^[ \t]*(?![^\r\n]*│)\S[^\r\n]* · [^\r\n]*…[ \t]*$/;

/**
 * The percentage meter vocabulary of TraeX's native Context cell — the single
 * source of truth for every footer/status predicate in botmux.
 *
 * Wording history observed in live panes:
 *  - older builds: "Context 100% left" (remaining) and "Context 0% used";
 *  - TraeX 0.223.0: "Context 100% unused" (the same meter renamed).
 * All three words stay accepted so older installs and recorded tapes keep
 * working. This is the meter cell BODY only: each caller composes its own row
 * geometry, anchors and boundaries, so extending the vocabulary never relaxes
 * the positional anti-forgery checks (the cell is only read in the live
 * footer below the composer, never from transcript/draft text).
 */
export const TRAEX_CONTEXT_PERCENT_SOURCE = '\\d+% (?:left|used|unused)';
/** Byte-stream ready-arm meter vocabulary. The readyPattern meter alternative
 * is unanchored (no `Context` prefix) and only a fallback for chunks that miss
 * the composer glyph, so it keeps the historical `left` arm and adds only the
 * 0.223.0 `unused` rename. Deliberately excludes `used`: bare `N% used` is
 * common disk/memory transcript output, and the anchored footer predicates
 * (which carry full geometry) still accept `used` via
 * {@link TRAEX_CONTEXT_PERCENT_SOURCE}. `pending` is likewise excluded: it is the
 * post-resume "usage not returned yet" cell and is only trustworthy in the
 * geometry-anchored live footer below the composer, never from a bare byte
 * stream (transcript text can quote it). */
export const TRAEX_CONTEXT_READY_METER_SOURCE = '\\d+% (?:left|unused)';
/** The full Context cell, including the pre-usage empty-session dash marker
 * and the post-resume `pending` state (usage not returned yet). Captures show
 * three dash glyphs: U+2014 (—), U+2013 (–) and ASCII '-'. The `pending` label
 * is exact lowercase as rendered by TraeX (verified in the 0.225.0 binary).
 * This is a cell BODY only: {@link MODEL_CONTEXT_ROW} supplies the live-footer
 * geometry anchor, so the word itself cannot match transcript/draft text. */
export const TRAEX_CONTEXT_CELL_SOURCE = `Context (?:${TRAEX_CONTEXT_PERCENT_SOURCE}|pending|[—–-])`;
/** Full model/context status row in the live footer geometry. */
const MODEL_CONTEXT_ROW = new RegExp(
  `^[ \\t]*\\S[^│\\r\\n]* · (?:[^│\\r\\n]* · )?${TRAEX_CONTEXT_CELL_SOURCE}(?: · [^\\r\\n]*)?[ \\t]*$`,
);

// Startup diagnostics (e.g. an unparsable SKILL.md) are collected in the
// bottom warning indicator, right-aligned on the hint row. A wide pane shows
// `⚠ N warning(s) · f2 to view`; narrow panes degrade it to `⚠ N · f2` and
// then bare `⚠ N` (measured thresholds: 52 / 25 / 15 cols). It is a notice,
// not an input owner, so a hint row carrying any of these shapes is still
// the native composer footer. Below ~25 cols the hint tokens themselves are
// dropped and the warning indicator becomes the whole footer row.
const WARNING_INDICATOR = '⚠[ \\t]+\\d+(?:[ \\t]+warnings?[ \\t]+·[ \\t]+f2[ \\t]+to[ \\t]+view|[ \\t]+·[ \\t]+f2)?';
const WARNING_SUFFIX = `(?:[ \\t]+${WARNING_INDICATOR})?`;
const WARNING_ONLY_ROW = new RegExp(`^[ \\t]*${WARNING_INDICATOR}[ \\t]*$`);
const NATIVE_HINT_TOKEN = '(?:\\? for shortcuts|← for agents)';
const ACCESS_HINT_PREFIX = '(?:(?:[☢▧] )?(?:Full Access|Read Only|Auto Mode|Workspace Edit|Auto|Default)(?: \\(shift\\+tab to cycle\\))?[ \\t]+·[ \\t]+)?';
function hintWithWarnings(hintToken: string): string {
  return `${hintToken}(?:[ \\t]+·[ \\t]+${hintToken})*${WARNING_SUFFIX}`;
}
const COMPLETE_STATUS_HINT_ROW = new RegExp(`^[ \\t]*${ACCESS_HINT_PREFIX}${hintWithWarnings(NATIVE_HINT_TOKEN)}[ \\t]*$`);

function composerFooterLayout(screen: string) {
  const rows = stripAnsiScreenText(screen).trimEnd().split(/\r?\n/);
  let composer = rows.length - 1;
  while (composer >= 0 && !PROMPT_ROW.test(rows[composer]!)) composer--;
  if (composer < 0 || !TRAEX_EMPTY_COMPOSER_HINTS.has(rows[composer]!.slice(1).trim())) return;
  const footer = rows.slice(composer + 1).filter(row => row.trim());
  // The bottom rule may be a line or a solid row of upper half-blocks.
  // The solid rule starts at column zero; wrapped draft rows are indented.
  const hasBottomRule = /^(?:[ \t]*─+|▀{3,})[ \t]*$/.test(footer[0] ?? '');
  if (hasBottomRule) footer.shift();
  return { rows, composer, footer, hasBottomRule };
}

/** Native /model overlays replace the composer. Match only the live tail
 * below the final rule, never an old menu quoted in the transcript. Return
 * the page identity so recovery waits for redraw before sending another Esc.
 * Captured on 0.213.1: model -> backend variant -> reasoning level. */
export function traexModelPickerPage(screen: string): string | undefined {
  const rows = stripAnsiScreenText(screen).trimEnd().split(/\r?\n/);
  if (!/^\s*enter confirm\s*\|\s*esc go back\s*$/.test(rows.at(-1) ?? '')) return;
  let start = rows.length - 1;
  while (start >= 0 && !/^[ \t]*─{3,}[^\r\n]*$/.test(rows[start]!)) start--;
  if (start < 0) return;
  const tail = rows.slice(start + 1);
  const title = tail.find(row => /^  Select (?:Model and (?:Effort|Mode)|Reasoning Level for .+)\s*$/.test(row));
  if (!title || !tail.some(row => /^[›❯][ \t]+\d+\. /.test(row))) return;
  return title.trim();
}

/**
 * True only when the row two above the composer is a live status row. The
 * row between is the composer's top rule: a ─ run in tmux captures, blank
 * after the renderer's cleanBoxDrawing, or carrying stale repaint text / a
 * title ("──── Output code block ─"). Anything ambiguous returns false — the
 * pre-0.209 behaviour (no viewport busy evidence), which never wedges input.
 */
export function traexViewportFooterBusy(screen: string): boolean {
  const rows = stripAnsiScreenText(screen).split(/\r?\n/);
  const composer = rows.findIndex(row => PROMPT_ROW.test(row));
  if (composer < 2) return false;
  return STATUS_ROW.test(rows[composer - 2]!);
}

/** A model turn may keep the initialized, empty type-ahead composer visible.
 * This is input evidence only, never an idle or rename-completion signal. */
export function traexActiveEmptyComposerReady(screen: string): boolean {
  const rows = stripAnsiScreenText(screen).trimEnd().split(/\r?\n/);
  let composer = rows.length - 1;
  while (composer >= 0 && !PROMPT_ROW.test(rows[composer]!)) composer--;
  if (composer < 2 || !TRAEX_EMPTY_COMPOSER_HINTS.has(rows[composer]!.slice(1).trim())) return false;
  const activity = rows[composer - 2]!;
  if (!STATUS_ROW.test(activity) || !TRAEX_PROGRESS_PATTERN.test(activity)
    || /Reviewing approval request|Queued for/i.test(activity)) return false;
  // Do not accept the provisional shortcut-only surface. Model/context cells
  // below this exact empty composer are independent initialization evidence.
  const footer = rows.slice(composer + 1).filter(row => row.trim());
  if (/^[ \t]*─+[ \t]*$/.test(footer[0] ?? '')) footer.shift();
  if (!MODEL_CONTEXT_ROW.test(footer[0] ?? '')
    && !TRUNCATED_STATUS_ROW.test(footer[0] ?? '')) return false;
  // Remove only the positively recognized model status row; all other draft,
  // dialog, login, loading and footer checks remain in the existing predicate.
  rows[composer - 2] = '';
  return traexRestoredComposerReady(rows.join('\n'), { requireThreadReady: true });
}

interface TraexComposerDraft {
  body: string;
  collapsedChars?: number;
  /** Plain-text row of the ❯ prompt, and the first row that is not part of the draft. */
  composer: number;
  end: number;
}

/** Parse a native draft and its draft-specific footer. A collapsed paste chip
 * carries only a length, never ownership of the content behind it. */
function traexComposerDraft(
  screen: string,
  opts: { requireThreadReady?: boolean; allowBusy?: boolean } = {},
): TraexComposerDraft | undefined {
  const rows = stripAnsiScreenText(screen).trimEnd().split(/\r?\n/);
  let composer = rows.length - 1;
  while (composer >= 0 && !PROMPT_ROW.test(rows[composer]!)) composer--;
  if (composer < 0) return undefined;
  for (let end = composer + 1; end < rows.length; end++) {
    const empty = [...rows.slice(0, composer), '❯', ...rows.slice(end)].join('\n');
    if (!traexRestoredComposerReady(empty, {
      requireThreadReady: opts.requireThreadReady !== false,
      draftFooter: true,
      allowBusy: opts.allowBusy === true,
    })) continue;
    const body = [rows[composer]!.slice(1), ...rows.slice(composer + 1, end)]
      .join('\n').trim();
    const chip = /^\[Pasted Content (\d+) chars?\]$/i.exec(body);
    return { body, composer, end, ...(chip ? { collapsedChars: Number(chip[1]) } : {}) };
  }
  return undefined;
}

/** Match only the live composer, never a pasted-content example in history.
 * Existing parked-submit callers may use a collapsed chip only together with
 * the worker's unchanged external-input generation: its count alone is not
 * ownership. Native rename recovery deliberately never uses that shortcut.
 * The provisional shortcut-only startup composer can show a pasted draft while
 * still dropping Enter, so it must not consume the worker's one-shot rescue. */
export function traexComposerHoldsInput(
  screen: string,
  input: string,
  opts: {
    requireThreadReady?: boolean;
    /** Compare only the exact terminal-lossy glyph sequence documented by
     * {@link composerTextKey}; visible emoji remain significant. */
    glyphTolerant?: boolean;
  } = {},
): boolean {
  if (!input.trim()) return false;
  const draft = traexComposerDraft(screen, opts);
  if (!draft) return false;
  if (draft.collapsedChars !== undefined) return draft.collapsedChars === Array.from(input).length;
  if (opts.glyphTolerant) return composerTextKey(draft.body) === composerTextKey(input);
  return draft.body.replace(/\s/g, '') === input.replace(/\s/g, '');
}

/** TRAE's native rename text dialog is not a composer even though it has a ❯
 * row. Recognise its live control footer and bounded title, never prose above. */
function traexRenameDialogVisible(screen: string): boolean {
  const rows = stripAnsiScreenText(screen).trimEnd().split(/\r?\n/);
  if (!/^\s*enter submit\s*\|\s*esc back\s*$/.test(rows.at(-1) ?? '')) return false;
  return rows.slice(-8).some(row => /^\s*Rename thread\s*$/.test(row));
}

/**
 * Where a native `/rename <title>` stands after its Enter (0.216.0, recorded).
 * `settled` only describes an empty composer; the worker still requires this
 * thread's durable rename receipt. `occupied` means an ordinary busy turn.
 * `blocked` means a dialog, picker, non-empty draft or paste chip explicitly
 * owns the input focus and must never time out into delivery. `unknown` preserves
 * the receipt-based fallback for future native footer layouts.
 */
export interface TraexSessionSurfaceEvidence {
  cursor?: { x: number; y: number };
  cells?: readonly ScreenRow[] | null;
}

type TraexHintComposerInputState = 'empty' | 'draft' | 'unknown';

/** A native hint can be identical to real input after Tab or Home. Existing
 * footers retain their screen-only legacy fallback, but the newly admitted
 * `Context pending` state must not turn that ambiguity into write permission:
 * non-empty pending hints require positive dim-placeholder evidence. */
function traexContextCellIsPending(row: string | undefined): boolean {
  return !!row && /(?:^| · )Context pending(?= · |[ \t]*$)/.test(row);
}

export function traexHintComposerInputState(
  { rows, composer }: Pick<ComposerFooterLayout, 'rows' | 'composer'>,
  evidence: TraexSessionSurfaceEvidence,
  contextRow?: string,
): TraexHintComposerInputState {
  if (!rows[composer]!.slice(1).trim()) return 'empty';
  const requirePositiveEmpty = traexContextCellIsPending(contextRow);
  const cursor = evidence.cursor;
  if (cursor && cursor.y === composer && cursor.x > 2) return 'draft';
  // Do not change legacy percentage/dash behavior: those surfaces may show a
  // non-dim native placeholder. Only the newly admitted pending state requires
  // positive dim-placeholder proof.
  if (!requirePositiveEmpty) return 'empty';
  const cells = evidence.cells;
  if (cells?.length) {
    const offset = alignedCellIndex(rows, composer, composer + 1, cells);
    if (offset === undefined) return 'unknown';
    const row = cells[composer + offset]!;
    for (let x = 1; x < row.length; x++) {
      const cell = row[x]!;
      if (!cell.ch.trim()) continue;
      // The native cursor is inverse even when it sits on a dim placeholder.
      if (cell.inverse && !cell.dim) continue;
      if (!cell.dim) return 'draft';
    }
    return 'empty';
  }
  return 'unknown';
}

export function traexSessionRenameSurface(
  screen: string,
  command: string,
  evidence: TraexSessionSurfaceEvidence = {},
): SessionRenameSurface {
  if (traexModelPickerPage(screen) || traexRenameDialogVisible(screen) || traexQuestionFlowVisible(screen)
    || detectCodexChoiceModal(screen)) {
    return 'blocked';
  }
  const layout = composerFooterLayout(screen);
  if (layout && composerFooterIsReady(layout, {})) {
    const contextRow = layout.footer.find(row => traexContextCellIsPending(row));
    return traexHintComposerInputState(layout, evidence, contextRow) === 'empty' ? 'settled' : 'blocked';
  }
  // Dialogs and actual composer content outrank busy chrome: a running turn
  // can coexist with a draft, paste chip or half-typed /rename.
  const draft = traexComposerDraft(screen, { allowBusy: true, requireThreadReady: false });
  if (draft && !TRAEX_EMPTY_COMPOSER_HINTS.has(draft.body)) {
    if (draft.collapsedChars !== undefined) return 'blocked';
    return nativeSessionRenameCommandMatches(draft.body, command) ? 'unsubmitted' : 'blocked';
  }
  if (traexViewportFooterBusy(screen)) return 'occupied';
  return 'unknown';
}

function cellLine(row: ScreenRow): string {
  return row.map(cell => cell.ch).join('').trimEnd();
}

/** Plain rows of `screen` and cell rows of the same viewport can differ by
 * trailing blank rows. Return the offset to add to a plain-row index, or
 * undefined when the draft span is not on this cell buffer. */
function alignedCellIndex(
  plain: readonly string[],
  plainIndex: number,
  end: number,
  cells: readonly ScreenRow[],
): number | undefined {
  const matchesAt = (offset: number): boolean => {
    for (let i = plainIndex; i < end; i++) {
      const row = cells[i + offset];
      if (!row || cellLine(row) !== (plain[i] ?? '')) return false;
    }
    return true;
  };
  if (matchesAt(0)) return 0;
  for (let offset = 1; offset + plainIndex < cells.length; offset++) {
    if (matchesAt(offset)) return offset;
  }
  return undefined;
}

/** A non-empty, ordinary composer draft is the only surface whose meaning
 * depends on dim-style evidence. Dialogs, pickers, question pages, paste chips
 * and static hints remain hard input owners even when cells are unavailable. */
function traexDimSuggestionDraft(screen: string): TraexComposerDraft | undefined {
  if (traexModelPickerPage(screen) || traexRenameDialogVisible(screen) || traexQuestionFlowVisible(screen)
    || detectCodexChoiceModal(screen)) return undefined;
  const draft = traexComposerDraft(screen, { allowBusy: true, requireThreadReady: false });
  if (!draft || draft.collapsedChars !== undefined || !draft.body || TRAEX_EMPTY_COMPOSER_HINTS.has(draft.body)) return undefined;
  return draft;
}

export function traexDimSuggestionMayExist(screen: string): boolean {
  return traexDimSuggestionDraft(screen) !== undefined;
}

/**
 * True when plain text calls this composer a draft, but every glyph in it is
 * SGR 2. TRAE draws both its static placeholder and the post-turn prompt
 * suggestion that way (ghost text; Tab accepts, the input buffer stays
 * empty). A typed draft has at least one normal-intensity glyph. Dialogs,
 * model pickers, question pages and paste chips stay owned by the caller.
 * Missing or mismatched cells fail closed.
 */
export function traexDimSuggestionMasksDraft(screen: string, cells: readonly ScreenRow[]): boolean {
  const draft = traexDimSuggestionDraft(screen);
  if (!draft) return false;
  const plain = stripAnsiScreenText(screen).trimEnd().split(/\r?\n/);
  const offset = alignedCellIndex(plain, draft.composer, draft.end, cells);
  if (offset === undefined) return false;
  let sawDim = false;
  for (let i = draft.composer; i < draft.end; i++) {
    const row = cells[i + offset]!;
    const glyph = i === draft.composer && PROMPT_ROW.test(plain[i] ?? '') ? 1 : 0;
    for (let x = glyph; x < row.length; x++) {
      const cell = row[x]!;
      if (!cell.ch.trim()) continue;
      // The CLI's own cursor is one inverse cell and sits on the suggestion.
      if (cell.inverse && !cell.dim) continue;
      if (!cell.dim) return false;
      sawDim = true;
    }
  }
  return sawDim;
}

/**
 * Fresh 0.211 startup and resume can paint an initialized composer without
 * the old model/directory banner. Only the bottom input surface and its
 * model/context footer can prove initialization. Context — is the native
 * empty-session footer before token usage exists; a restored session can
 * briefly render `Context pending` until usage is returned. Both are
 * usage-unknown cells accepted only in the live footer geometry.
 * The worker supplies an authoritative rendered viewport, never raw PTY bytes.
 */
export function traexRestoredComposerReady(screen: string, opts: TraexComposerReadyOptions = {}): boolean {
  const layout = composerFooterLayout(screen);
  return !!layout && composerFooterIsReady(layout, opts);
}

interface TraexComposerReadyOptions {
  resumedSession?: boolean;
  requireThreadReady?: boolean;
  nativeIdleReported?: boolean;
  /** The footer belongs to a composer holding a draft (the caller blanked
   * the draft rows). TraeX swaps the native hint row for draft-only hints
   * then; only traexComposerHoldsInput judges such a surface. */
  draftFooter?: boolean;
  /** Rename classification must still parse a draft while a turn is busy. */
  allowBusy?: boolean;
}

type ComposerFooterLayout = NonNullable<ReturnType<typeof composerFooterLayout>>;

/** Shared input-safety guard for the ordinary footer and the terminal-session
 * cursor probe. `rows` are ANSI-stripped and `composer` is the live prompt row.
 * The model cell rejects only a loading model, never a cwd named "loading";
 * login can be taller than the nearby live region, while activity is scoped to
 * the live rows beside the composer so quoted transcript examples do not block. */
export function traexComposerSurfaceSafetyBlocked(
  rows: readonly string[],
  composer: number,
  modelStatusRow: string | undefined,
  opts: { allowBusy?: boolean } = {},
): boolean {
  if (modelStatusRow && /\bloading\b/i.test(modelStatusRow.split(' · ', 1)[0]!)) return true;
  if (rows.slice(0, composer).some(row => /^(?:Sign in\b|Press (?:enter|return) to open (?:the )?browser\b|(?:waiting for|awaiting) authori[sz]ation\b)/i.test(row))) return true;
  if (opts.allowBusy === true) return false;
  const live = rows.slice(Math.max(0, composer - 3), composer + 1).join('\n');
  return /(?:model|directory):[ \t]*loading\b|Resuming session|esc to interr?upt|Queued for (?:capacity|next turn)|(?:^[ \t]*(?:[└├│][ \t]*)?Too many (?:current )?requests(?: right now)?\b|Too many (?:current )?requests(?: right now)?\. (?:You're in the queue|Your queue position is))/im.test(live);
}

function composerFooterIsReady(
  { rows, composer, footer, hasBottomRule }: ComposerFooterLayout,
  opts: TraexComposerReadyOptions,
): boolean {
  if (footer.length < 1 || footer.length > 2) return false;
  // An owned native idle/done proves initialization even when a newer CLI
  // changes its status cells. Still require a known EMPTY prompt and a rule
  // immediately below it: otherwise an unknown row may be wrapped draft text.
  // Screen-only callers never get this exception.
  const reportedIdleFooter = opts.nativeIdleReported === true && hasBottomRule;
  // Recorded 0.212.1 cold start: marketplace Git access failure replaces
  // BOTH native footer rows with a nonblocking notification for ~30s. The
  // initialized startup banner and an empty composer still prove readiness.
  // An exact resume can scroll that cold-start banner out of the viewport;
  // its host-provided launch context replaces the banner requirement only
  // for this known nonblocking notification, never arbitrary dialog text.
  const startupRows = rows.slice(0, composer);
  // With [tui] status_line=[] and approval_policy=never the initialized
  // footer is intentionally identical to the provisional bare-hint row.
  // Native idle cannot distinguish them (a stalled catalog also reports it),
  // but the native content ABOVE the composer can: 0.214.1 PTY recordings with
  // a hung catalog proxy show the welcome/tip only after initialization, and
  // cold-resume recordings likewise paint restored transcript rows only after
  // the resume has completed. This is independent of the hidden status cells.
  const initializedStartupContent = startupRows.some(row =>
    /^[ \t]*Good (?:morning|afternoon|evening),[ \t]*\S/.test(row)
    || /^[ \t]*Tip:[ \t]+\S/.test(row)
    || /^[ \t]*▍[ \t]+\S/.test(row)
    || /^[ \t]*Worked for \d/.test(row));
  const repositoryNotice = footer.length === 1
    && /^[ \t]*无法访问 Git 仓库 `[^`\r\n]+`，请确认该仓库权限或地址。[ \t]*$/.test(footer[0]!)
    && (opts.resumedSession === true || (
      startupRows.some(row => /^[ \t]*(?:█ ◆ ◆ █[ \t]+)?TRAE CLI \(v\d[^\r\n]*\)[ \t]*$/.test(row))
      && startupRows.some(row => /^[ \t]*permissions:[ \t]+\S/.test(row))
    ))
    && !startupRows.some(row => /(?:model|directory):[ \t]*loading\b/i.test(row));
  // TraeX 0.214.1 cold start draws the empty composer with a bare shortcut
  // hint before the model/context footer resolves (measured: the model list
  // fetch can take tens of seconds, leaving this frame on screen past the
  // first-prompt hard timeout). Accept it only when the single footer row
  // consists solely of native hint tokens. Recorded blocking pages (folder
  // trust, migration, hooks review, sign-in, session lock) replace the
  // composer and fail the empty-composer hint check above; anything rendered
  // above an intact composer is covered by the worker's startup-blocker
  // probes and its flush-time re-checks, not by this predicate.
  // A large paste collapses into a `[Pasted Content N chars]` chip and the
  // hint row becomes the chip's own key hint (0.214.1 and 0.216.0, recorded:
  // bold `paste again` + dim ` expand`). Below the provisional composer it is
  // the whole footer; below an initialized one it follows the model/context
  // row and stays until the footer is redrawn. It never renders under an empty
  // composer, so only a draft-holding footer may carry it.
  const hintToken = opts.draftFooter
    ? '(?:\\? for shortcuts|← for agents|paste again expand)'
    : NATIVE_HINT_TOKEN;
  const hintOnlyRow = new RegExp(`^[ \\t]*${hintWithWarnings(hintToken)}[ \\t]*$`);
  const warningOnlyFooter = WARNING_ONLY_ROW.test(footer[footer.length - 1]!);
  const shortcutOnlyFooter = footer.length === 1 && (hintOnlyRow.test(footer[0]!) || warningOnlyFooter);
  // A fresh 0.214.1 TUI paints this provisional surface BEFORE its app-server
  // thread/start response. It accepts paste then, but drops Enter; the draft
  // survives once initialization finishes. The general restoration predicate
  // keeps its legacy hint/notice support. The native first-input fence
  // requires either a resolved model footer or the independently initialized
  // startup/transcript content above (which also covers a hidden status line).
  // A native idle cannot vouch for the shortcut-only surface itself: 0.214.1
  // and 0.216.0 (fresh and resumed) report idle on it while the model catalog
  // fetch stalls, and still drop Enter. It still vouches for the repository
  // notice, which hides both footer rows of an otherwise unknown state.
  if (opts.requireThreadReady
    && ((shortcutOnlyFooter && !initializedStartupContent)
      || (repositoryNotice && !opts.nativeIdleReported))) return false;
  // A working directory wider than the pane truncates the model/context row
  // with a U+2026 ellipsis before the Context cell can render. Such a row
  // still contains the native ` · ` cell separator and ends on the
  // truncation marker, which ordinary notifications never do. The bottom
  // pane only emits native status cells (toasts render above the composer),
  // so this arm deliberately trusts the footer-region geometry; revisit it if
  // a future build moves notification content below the composer.
  if (!reportedIdleFooter && !repositoryNotice && !shortcutOnlyFooter
    && !MODEL_CONTEXT_ROW.test(footer[0]!)
    && !TRUNCATED_STATUS_ROW.test(footer[0]!)) return false;
  // approval_policy=never and custom permission profiles (e.g. a managed
  // qdh-topic profile) omit the standard permission label, so the second
  // footer row is a bare hint row; on a narrow pane the hint tokens are
  // dropped entirely and only the width-degraded warning indicator remains.
  if (!reportedIdleFooter && footer.length === 2 && !hintOnlyRow.test(footer[1]!) && !WARNING_ONLY_ROW.test(footer[1]!)
    && !/^[ \t]*(?:[☢▧] )?(?:Full Access|Read Only|Auto Mode|Workspace Edit|Auto|Default)[^\r\n]* · (?:\? for shortcuts|← for agents)/.test(footer[1]!)) return false;
  return !traexComposerSurfaceSafetyBlocked(
    rows,
    composer,
    repositoryNotice ? undefined : footer[0],
    { allowBusy: opts.allowBusy === true },
  );
}

// ---------------------------------------------------------------------------
// Capacity/queue footer parsing. Moved verbatim from traex.ts so the core
// execution-activity projection can depend on these pure screen predicates
// without loading the full TraeX adapter module graph (model catalogs,
// transcript services, …). traex.ts re-exports traexCapacityQueueVisible for
// its existing worker/test import surface.
// ---------------------------------------------------------------------------

/** Capacity-only evidence for the experimental auto-model pool.
 *
 * This is deliberately narrower than TRAEX_ACTIVE_BUSY_PATTERN: ordinary
 * working labels, `Queued for next turn`, and generic interrupt footers must
 * never rotate a model. The worker also requires an exact active managed turn
 * before acting on this display-only signal.
 */
const TRAEX_CAPACITY_QUEUE_PATTERN = new RegExp(
  [
    `^[ \\t]*[${TRAEX_SPINNER_FRAMES}⋄✧◇✦❖◈◆][ \\t]+Queued for capacity[ \\t]+\\([^\\r\\n]*esc to interrupt\\)[ \\t]*$`,
    // TRAE 0.218.0 renames the capacity queue to "Queued · lower priority (… esc to interrupt)".
    `^[ \\t]*(?:[${TRAEX_SPINNER_FRAMES}⋄✧◇✦❖◈◆][ \\t]+)?Queued[ \\t]*[·•][ \\t]*lower priority[ \\t]+\\([^\\r\\n]*esc to interrupt\\)[ \\t]*$`,
    `^[ \\t]*(?:[└├│][ \\t]*)?Too many (?:current )?requests(?: right now)?\\. (?:You're in the queue(?: at position[ \\t]+\\d+)?|Your queue position is[ \\t]+\\d+)\\.?[ \\t]*$`,
  ].join('|'),
  'im',
);

/** The native pending-input panel can push live activity above the final
 * twelve rows. Only skip a verified panel between its exact header and the
 * bottom composer/footer; quoted or arbitrary history keeps the narrow scan. */
export function traexCurrentActivityRows(screen: string): string[] {
  const rows = screen.trimEnd().split(/\r?\n/);
  let composer = rows.length - 1;
  while (composer >= 0 && !/^[›❯](?:[ \t]|$)/.test(rows[composer]!)) composer--;
  if (composer >= 0) {
    const footer = rows.slice(composer + 1).filter(row => row.trim());
    if (/^[ \t]*─+[ \t]*$/.test(footer[0] ?? '')) footer.shift();
    const nativeFooter = footer.length >= 1 && footer.length <= 2
      && MODEL_CONTEXT_ROW.test(footer[0]!)
      && (footer.length === 1 || /^[ \t]*(?:☢ )?(?:Full Access|Read Only|Auto|Default)[^\r\n]* · (?:\? for shortcuts|← for agents)/.test(footer[1]!));
    if (nativeFooter) {
      let sawInput = false;
      for (let index = composer - 1; index >= 0; index--) {
        const row = rows[index]!;
        if (/^Send after tool call[ \t]+[·•][ \t]+esc to interrupt and send[ \t]+[·•][ \t]+↑ to edit[ \t]*$/.test(row)) {
          if (sawInput) return rows.slice(0, index).slice(-12);
          break;
        }
        if (/^[›❯](?:[ \t]|$)/.test(row)) sawInput = true;
        else if (!/^[ \t]*$|^[ \t]*─+[ \t]*$|^ {2}\S/.test(row)) break;
      }
    }
  }
  return rows.slice(-12);
}

export function traexCurrentFooterState(screen: string): 'capacity' | 'progress' | 'other' | undefined {
  // In no-alt-screen mode an earlier queue row can remain above the current
  // thinking row. The latest activity, rather than elapsed time, wins.
  for (const row of traexCurrentActivityRows(screen).reverse()) {
    if (TRAEX_PROGRESS_PATTERN.test(row)) return 'progress';
    if (TRAEX_CAPACITY_QUEUE_PATTERN.test(row)) return 'capacity';
    if (/Queued for next turn/.test(row)) return 'other';
  }
  return undefined;
}

export function traexCapacityQueueVisible(screen: string): boolean {
  return !!screen && traexCurrentFooterState(screen) === 'capacity';
}

/** A ready composer may hide its Context cell. Before restarting it, require
 * an identifiable model and complete evidence in the remaining footer. */
export function traexReadyComposerModelCell(screen: string): string | undefined {
  const layout = composerFooterLayout(screen);
  if (!layout || !composerFooterIsReady(layout, {})) return;
  const [status, hint] = layout.footer;
  if (!status) return;
  const cells = status.trim().split(' · ');
  const [model, cwd] = cells;
  if (MODEL_CONTEXT_ROW.test(status)) return model;
  // The cutoff must be in the sole path cell. Other status cells or
  // unrecognized text after the footer hints leave the screen ambiguous.
  if (cells.length !== 2 || !TRUNCATED_STATUS_ROW.test(status)
    || !cwd || !/^(?:\/|~\/|[A-Za-z]:[\\/]|\\\\)/.test(cwd)) return;
  if (hint && !COMPLETE_STATUS_HINT_ROW.test(hint) && !WARNING_ONLY_ROW.test(hint)) return;
  return model;
}
