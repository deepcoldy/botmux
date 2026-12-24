import type { PtyHandle, SessionRenameSurface, TerminalInputState } from '../adapters/cli/types.js';
import { findCodexRolloutSetByPid } from './codex-transcript.js';
import { stripAnsiScreenText } from '../utils/idle-detector.js';
import { detectCodexComposerState } from './codex-composer-state.js';
import { nativeSessionRenameCommandMatches } from '../utils/session-rename-text.js';
import { detectCodexChoiceModal } from '../utils/codex-choice-modal.js';
import { hasCodexComposerBorders } from '../utils/codex-composer-border.js';

export const CODEX_ACTIVE_BUSY_PATTERN = /Working[^\r\n]{0,160}esc to interrupt/i;

type Resolution =
  | { kind: 'legacy' }
  | { kind: 'terminal'; sessionId: string }
  | { kind: 'unavailable' };

// Scope evidence to a backend generation, never to CODEX_HOME or the daemon.
const bindings = new WeakMap<PtyHandle, { pid: number; sessionId: string }>();
const pending = new WeakMap<PtyHandle, Promise<Resolution>>();

/** Called only after an exact history match containing this write's random
 * marker. Pin the proof to the submitting backend and its original process;
 * a delayed receipt from a replaced process must not bind its successor. */
export function bindCodexSessionFromCorrelatedInput(
  terminal: PtyHandle, pid: number, sessionId: string,
): boolean {
  if (terminal.cliPid !== pid) return false;
  bindings.set(terminal, { pid, sessionId: sessionId.toLowerCase() });
  return true;
}

export function codexTerminalSessionIsBound(terminal: PtyHandle, sessionId: string): boolean {
  const binding = bindings.get(terminal);
  return binding !== undefined && binding.pid === terminal.cliPid
    && binding.sessionId === sessionId.toLowerCase();
}

/** Display-only composer hints embedded in codex-cli 0.146.1. Startup,
 * rename, normal delivery and keepalive all accept this exact inventory only
 * when the cursor still sits at the composer's native Home position. */
const CODEX_0146_COMPOSER_HINTS: ReadonlySet<string> = new Set([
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

type CodexNativeComposerOptions = { allowCodex0146Hints?: boolean };

function isCodexNativeComposerHint(body: string): boolean {
  const normalized = body.replace(/\s+/g, ' ').trim();
  return normalized === 'Ask Codex to do anything' || CODEX_0146_COMPOSER_HINTS.has(normalized);
}

/** Codex 0.174+ frames the composer with horizontal box-drawing rules (`─{8,}`).
 * Strip at most one leading bottom-border row before validating the native
 * 1-2 row footer; never strip rules inside or after the footer so bordered
 * dialogs/cards still fail closed. */
const CODEX_COMPOSER_BORDER_ROW = /^\s*─{8,}\s*$/;

export function codexComposerFooterRows(below: string[]): string[] {
  const nonEmpty = below.filter(row => row.trim());
  return nonEmpty.length > 1 && CODEX_COMPOSER_BORDER_ROW.test(nonEmpty[0]!)
    ? nonEmpty.slice(1)
    : nonEmpty;
}

export function codexEmptyComposerFooter(
  state: ReturnType<NonNullable<PtyHandle['captureInputState']>> | undefined,
  opts: CodexNativeComposerOptions = {},
): string | undefined {
  if (!state) return undefined;
  const viewport = stripAnsiScreenText(state.viewport);
  // A centered confirmation or the native rename dialog can leave a perfectly
  // plausible composer/backdrop behind. Never mistake that backdrop for input.
  if (codexRenameDialogVisible(viewport) || detectCodexChoiceModal(viewport)) return undefined;
  const lines = viewport.split(/\r?\n/);
  if (detectCodexComposerState({ ...state, viewport: lines.join('\n') }) !== 'empty') return undefined;
  const line = lines[state.cursor.y];
  if (line === undefined) return undefined;
  // Cursor position alone cannot distinguish a draft whose cursor is at Home.
  // Accept only an empty row or the known native placeholder, plus a live
  // initialized footer below it. Unknown placeholders fail closed.
  const prompt = /^(\s*)[›»](?: (.*))?$/.exec(line);
  if (!prompt) return undefined;
  const ghostText = (prompt[2] ?? '').trimEnd();
  const nativeGhostText = ghostText === '' || ghostText === 'Ask Codex to do anything'
    || (opts.allowCodex0146Hints === true && CODEX_0146_COMPOSER_HINTS.has(ghostText));
  if (!nativeGhostText || state.cursor.x !== (prompt[1]?.length ?? 0) + 2) return undefined;
  // Match native state rows, not words inside transcript prose or tool output.
  // The 0.174 pair is skipped ONLY when the upper/lower rules are strictly
  // equal and adjacent (hasCodexComposerBorders); a lone or mismatched rule
  // stays in the footer band and fails the 1-2 row shape below. The broader
  // codexComposerFooterRows strip remains used by the restored/resumed and
  // rename fallback paths, which lack this cursor-relative pair geometry.
  const borderRows = hasCodexComposerBorders(lines, state.cursor.y) ? 1 : 0;
  const below = lines.slice(state.cursor.y + 1 + borderRows);
  const footer = below.slice(0, 4).filter(row => row.trim());
  // Busy/loading evidence is meaningful only next to the live composer. The
  // same words can remain in scrollback after capacity recovers (or appear in
  // ordinary transcript prose); scanning the whole viewport would then make a
  // healthy empty composer fail closed forever.
  const composerNeighborhood = lines.slice(
    Math.max(0, state.cursor.y - 3),
    Math.min(lines.length, state.cursor.y + 5 + borderRows),
  ).join('\n');
  if (footer.length < 1 || footer.length > 2 || below.slice(4).some(row => row.trim())
    || /^\s*(?:(?:[^\w\s]\s+)?(?:Queued for capacity|Resuming session)\b|│\s*(?:model|directory):\s*loading\b)/im.test(composerNeighborhood)) return undefined;
  return codexNativeFooterRows(footer);
}

/** Positive, fail-closed evidence for unattended writes into Codex.
 *
 * Cursor position catches the common draft case while the exact native
 * placeholder + bounded footer check catches a draft whose cursor was moved
 * back to Home, stale scrollback prompts, pickers, and startup/loading screens.
 */
export function codexNativeComposerState(
  state: ReturnType<NonNullable<PtyHandle['captureInputState']>> | undefined,
  opts: CodexNativeComposerOptions = {},
): 'empty' | 'draft' | 'unknown' {
  const coarse = detectCodexComposerState(state);
  if (coarse !== 'empty') return coarse;
  return codexEmptyComposerFooter(state, opts) !== undefined ? 'empty' : 'unknown';
}

/** A visible Codex draft on the current, idle composer. A collapsed paste
 * reports only a character count, so this check requires the caller to have
 * tracked exclusive pane ownership from before the paste. */
export function codexComposerHoldsParkedPaste(state: TerminalInputState, text: string): boolean {
  const rows = stripAnsiScreenText(state.viewport).split(/\r?\n/);
  const chars = Array.from(text).length;
  const chip = `[Pasted Content ${chars} chars]`;
  const cursorRow = rows[state.cursor.y]?.trimEnd() ?? '';
  const collapsed = chars > 1000 && cursorRow.endsWith(chip);
  const draftLines = collapsed ? [chip] : text.split('\n');
  const first = state.cursor.y - draftLines.length + 1;
  const prompt = /^( *[›»] )(.*)$/.exec(rows[first]?.trimEnd() ?? '');
  if (!prompt) return false;
  const [, prefix = '', body = ''] = prompt;
  if (body !== draftLines[0] || !body || state.cursor.x <= prefix.length) return false;
  if (collapsed && state.cursor.x !== prefix.length + chip.length) return false;
  const indent = ' '.repeat(prefix.length);
  if (!draftLines.slice(1).every((line, index) =>
    rows[first + index + 1]?.trimEnd() === (line ? indent + line : ''))) return false;
  // Apply the normal composer geometry, footer and modal checks to the same
  // screen with the verified draft replaced by a native empty row.
  const nearby = [...rows.slice(Math.max(0, first - 6), first), ...rows.slice(state.cursor.y + 1, state.cursor.y + 5)].join('\n');
  if (/esc to interrupt|tab to queue|queued for capacity|resuming session/i.test(nearby)) return false;
  rows.splice(first, draftLines.length, prefix);
  return codexEmptyComposerFooter({
    viewport: rows.join('\n'),
    cursor: { x: prefix.length, y: first },
  }) !== undefined;
}

function emptyComposerFooter(terminal: PtyHandle): string | undefined {
  return codexEmptyComposerFooter(terminal.captureInputState?.());
}

/** Validate the native one/two-row footer after the caller bounds its location. */
export function codexNativeFooterRows(footer: string[]): string | undefined {
  if (footer.length < 1 || footer.length > 2) return undefined;
  if (footer.some(row => /^\s*(?:press\s+)?enter\b[^\r\n]*\besc\b/i.test(row)
    || /^\s*enter\s+submit\s*\|\s*esc\s+back\s*$/i.test(row))) return undefined;
  if (footer.length === 1) {
    const row = footer[0]!.trim();
    const nativeSingle = row.includes(' · ')
      || /^Context\s+\d+%\s+(?:left|used)\b/i.test(row)
      || /^\d+%\s+context\s+(?:left|used)\b/i.test(row)
      || /^\d+%\s+(?:left|used)\b/i.test(row)
      || /^⚠(?:️)?\s*\d+\b/.test(row)
      || /^(?:← for agents|\? for shortcuts|esc to interrupt|tab to queue)\b/.test(row)
      || codexFooterSessionId(row) !== undefined;
    if (!nativeSingle) return undefined;
  }
  // The second footer row is the native hints/warning row. A warning-only row
  // is native too: when hints are hidden the warning is the only thing left in
  // that row. Codex degrades the notice by width: `\u26a0 N warnings \u00b7 f2
  // to view` -> `\u26a0 N \u00b7 f2` -> `\u26a0 N`, so accept the shared
  // `\u26a0 N` prefix (the optional \uFE0F covers the emoji-presentation
  // glyph). This gates the row shape only; it never feeds ID extraction.
  if (footer.length === 2
    && !/^\s*(?:\u2190 for agents|\? for shortcuts|esc to interrupt|tab to queue)\b/.test(footer[1] ?? '')
    && !/^\s*\u26a0(?:\ufe0f)?\s*\d+\b/.test(footer[1] ?? '')) return undefined;
  return footer.map(row => row.trim()).join('\n');
}

/** Codex's native rename text dialog owns Enter even though it renders a › row. */
function codexRenameDialogVisible(viewport: string): boolean {
  const rows = viewport.trimEnd().split(/\r?\n/);
  if (!/^\s*enter submit\s*\|\s*esc back\s*$/.test(rows.at(-1) ?? '')) return false;
  return rows.slice(-8).some(row => /^\s*Rename thread\s*$/.test(row));
}

/**
 * Where a native Codex `/rename <title>` stands after its Enter.
 * `settled` only describes an empty composer; the worker separately requires
 * this thread's durable receipt. Known busy turns are `occupied`; dialogs,
 * pickers and non-empty drafts are `blocked` and never time out into delivery.
 * An unrecognised footer stays `unknown` so a matching receipt can still settle
 * a future native layout.
 */
export function codexSessionRenameSurface(
  evidence: { viewport: string; cursor?: { x: number; y: number } },
  command: string,
): SessionRenameSurface {
  const viewport = stripAnsiScreenText(evidence.viewport);
  if (detectCodexChoiceModal(viewport) || codexRenameDialogVisible(viewport)) return 'blocked';
  const rows = viewport.split(/\r?\n/);
  let composer = rows.length - 1;
  while (composer >= 0 && !/^\s*[›»](?:\s|$)/.test(rows[composer]!)) composer--;
  if (composer < 0) {
    return CODEX_ACTIVE_BUSY_PATTERN.test(rows.slice(-6).join('\n')) ? 'occupied' : 'unknown';
  }
  const composerPrompt = /^(\s*)[›»](?:\s|$)/.exec(rows[composer]!)!;
  const composerHomeX = (composerPrompt[1]?.length ?? 0) + 2;
  const neighborhood = rows.slice(Math.max(0, composer - 4), composer + 5).join('\n');
  const cursor = evidence.cursor ?? { x: composerHomeX, y: composer };
  const nativeState = codexNativeComposerState({ viewport, cursor }, { allowCodex0146Hints: true });
  if (nativeState === 'empty') {
    return CODEX_ACTIVE_BUSY_PATTERN.test(neighborhood) ? 'occupied' : 'settled';
  }
  for (let end = composer + 1; end < rows.length; end++) {
    if (codexNativeFooterRows(codexComposerFooterRows(rows.slice(end))) === undefined) continue;
    const composerText = rows[composer]!.replace(/^\s*[›»]/, '').trim();
    // With the cursor still at Home, unfamiliar continuation rows may be new
    // native chrome. Once the cursor proves multiline input, judge those rows.
    if (!composerText && cursor.x === composerHomeX && cursor.y === composer) return 'unknown';
    const body = [rows[composer]!.replace(/^\s*[›»]/, ''), ...rows.slice(composer + 1, end).filter(row =>
      !/^\s*(?:[^\w\s]\s+)?(?:Queued for capacity|Resuming session)\b/i.test(row)
      && !/^\s*│\s*(?:model|directory):\s*loading\b/i.test(row)
      && !CODEX_ACTIVE_BUSY_PATTERN.test(row)
    )].join('');
    // A bare prompt with an unfamiliar footer is unknown, never a human draft.
    if (!body.trim()) return 'unknown';
    if (isCodexNativeComposerHint(body) && cursor.x === composerHomeX && cursor.y === composer) {
      // Ghost hints may wrap on narrow screens. Busy/loading chrome means the
      // turn is occupied; unfamiliar chrome stays unknown, never hard-blocked.
      return CODEX_ACTIVE_BUSY_PATTERN.test(neighborhood) ? 'occupied' : 'unknown';
    }
    return nativeSessionRenameCommandMatches(body, command) ? 'unsubmitted' : 'blocked';
  }
  if (nativeState === 'draft') return 'blocked';
  return CODEX_ACTIVE_BUSY_PATTERN.test(neighborhood) ? 'occupied' : 'unknown';
}

// A complete Codex thread UUID (the `thread-id` / legacy `session-id` item).
const THREAD_ID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// The ID must OPEN its segment and be a standalone whitespace-delimited
// token: only leading whitespace / braille spinners may precede it (stripped
// above), and the very next character after the id must be whitespace or the
// segment end. This anchoring keeps a cwd segment such as `/tmp/<uuid>` from
// impersonating the thread id -- there the UUID does not start the segment --
// and rejects glued path/file/colon suffixes (`<id>.json`, `<id>/sub`,
// `<id>:x`) even though those punctuation marks are not word characters. A
// space-separated suffix is allowed because the TUI right-aligns notices after
// the id on the same segment using space padding, not ` \u00b7 `: busy
// spinners and the `\u26a0 N warnings \u00b7 f2 to view` notice.
const THREAD_ID_OPENING_SEGMENT = new RegExp(`^(${THREAD_ID_PATTERN})(?:\\s([\\s\\S]*))?$`, 'i');
const THREAD_ID_ANYWHERE = new RegExp(THREAD_ID_PATTERN, 'i');

/** Parse one complete native thread-id segment from an already bounded footer. */
export function codexFooterSessionId(footer: string): string | undefined {
  // Read only the live footer: UUIDs in scrollback, pasted drafts, and old
  // /status cards are not evidence.
  const ids = footer
    .split(/\n|\s+\u00b7\s+/)
    // Busy spinners are plain braille characters, not ANSI escapes. Strip that
    // known decoration at segment boundaries; a /tmp/<uuid> prefix is kept.
    .map(segment => segment.replace(/^[\s\u2800-\u28ff]+|[\s\u2800-\u28ff]+$/g, ''))
    .flatMap((segment): string[] => {
      const match = THREAD_ID_OPENING_SEGMENT.exec(segment);
      if (!match) return [];
      const [, id, remainder] = match;
      // A second UUID inside the trailing decoration is ambiguous (one thread
      // never renders two ids) -- drop the segment instead of guessing.
      if (THREAD_ID_ANYWHERE.test(remainder ?? '')) return [];
      return [id!.toLowerCase()];
    });
  return ids.length === 1 ? ids[0] : undefined;
}

/**
 * Older/embedded TUIs own their rollout fds. Shared-daemon TUIs do not, and
 * daemon fds include unrelated panes. Read the original TUI's live thread-id
 * footer without writing commands into the conversation. Refresh on every
 * submission to follow local thread switches. Available footer IDs supplement
 * the PID/rollout ownership evidence used for submission confirmation.
 */
export function refreshCodexTerminalSession(terminal: PtyHandle): Promise<Resolution> {
  const inFlight = pending.get(terminal);
  if (inFlight) return inFlight;
  const task = refresh(terminal).finally(() => pending.delete(terminal));
  pending.set(terminal, task);
  return task;
}

async function refresh(terminal: PtyHandle): Promise<Resolution> {
  bindings.delete(terminal);
  const pid = terminal.cliPid;
  if (!pid || terminal.expectedCodexSessionId) return { kind: 'legacy' };
  const owned = findCodexRolloutSetByPid(pid);
  if (owned === undefined || owned.size > 0 || !terminal.captureInputState) return { kind: 'legacy' };
  try {
    const footer = emptyComposerFooter(terminal);
    if (footer !== undefined) {
      const footerSessionId = codexFooterSessionId(footer);
      if (footerSessionId && terminal.cliPid === pid) {
        bindings.set(terminal, { pid, sessionId: footerSessionId });
        return { kind: 'terminal', sessionId: footerSessionId };
      }
    }
  } catch { /* Closed pane or unsupported snapshot: keep the binding unproven. */ }
  return { kind: 'unavailable' };
}
