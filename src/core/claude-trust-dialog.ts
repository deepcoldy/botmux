import { stripAnsiScreenText } from '../utils/idle-detector.js';

export interface ClaudeFolderTrustContext {
  /** Canonical cwd expected for this CLI generation. The dialog must print the
   *  same path; text that merely resembles another folder's dialog fails closed. */
  workingDir: string;
  /** Canonical OS home directory. HOME identity is a launch fact, not optional
   *  marketing/help text which some Claude builds omit from the viewport. It is
   *  also used to keep the conservative early-Yes refusal on the HOME form. */
  homeDir: string;
  /** The new "Trust this folder?" form defaults to No-first for every folder in
   *  2.1.357. initial accepts only the structurally-proven No→Down move; Enter
   *  is unlocked solely by the post-Down capture proving Yes on that same dialog. */
  phase: 'initial' | 'postDown';
}

/**
 * Classification of the authoritative viewport. The worker acts on the kind:
 * - action: a key is authorised (enter / down), with the verified HOME flag.
 * - wait:   the matching dialog is still rendering / still shows No after Down;
 *           the caller may re-capture within a bounded window without losing phase.
 * - hold:   the matching dialog is in a state policy refuses to act on (an
 *           operator-selected early Yes on the HOME form, or a selected No on
 *           the legacy layout); stop and leave it to the operator.
 * - absent: the viewport is not the exact expected dialog (wrong folder, more
 *           than one title, mixed frames, ambiguous rows); fail closed and reset.
 */
export type ClaudeFolderTrustOutcome =
  | { kind: 'action'; action: 'enter' | 'down'; home: boolean }
  | { kind: 'wait' }
  | { kind: 'hold' }
  | { kind: 'absent' };

const CLAUDE_LEGACY_TITLE = /^[ \t│┃]*Quick safety check: Is this a project you created or one you trust\?[ \t]*$/;
const CLAUDE_NEW_TITLE = /^[ \t│┃]*Trust this folder\?[ \t]*$/;
const OPTION_ROW = /^[ \t│┃]*(❯)?[ \t]*(?:\d+[.)][ \t]*)?(Yes, I trust this folder|No, exit)[ \t]*$/;

type TitleKind = 'legacy' | 'new';

function titleKind(line: string): TitleKind | null {
  if (CLAUDE_NEW_TITLE.test(line)) return 'new';
  if (CLAUDE_LEGACY_TITLE.test(line)) return 'legacy';
  return null;
}

interface OptionRows {
  yes: number[];
  no: number[];
  selectedYes: number[];
  selectedNo: number[];
}

/** Collect Yes/No rows within ONE dialog region (lines after its title). */
function optionRows(lines: readonly string[]): OptionRows {
  const rows: OptionRows = { yes: [], no: [], selectedYes: [], selectedNo: [] };
  for (const [index, line] of lines.entries()) {
    const match = OPTION_ROW.exec(line);
    if (!match) continue;
    const isYes = match[2] === 'Yes, I trust this folder';
    (isYes ? rows.yes : rows.no).push(index);
    if (match[1]) (isYes ? rows.selectedYes : rows.selectedNo).push(index);
  }
  return rows;
}

/**
 * Inspect the CURRENT terminal viewport before Botmux presses a key in Claude
 * Code's folder-trust dialog. PTY chunks only arm a delayed check; they never
 * authorise input themselves. Folder identity comes from the actual launch cwd
 * and HOME, not from the "This is your home folder" line (absent in real builds
 * such as 2.1.357). Every shape that cannot be bound to a single coherent dialog
 * fails closed as `absent`.
 */
export function inspectClaudeFolderTrustDialog(
  rawScreen: string,
  context: ClaudeFolderTrustContext,
): ClaudeFolderTrustOutcome {
  const screen = stripAnsiScreenText(rawScreen ?? '');
  if (!screen || !context.workingDir || !context.homeDir) return { kind: 'absent' };
  const lines = screen.split(/\r?\n/);

  // A viewport may contain at most one trust title. Two titles means two frames
  // stitched together (or a residual title plus the live dialog): never authorise.
  const titles: { index: number; kind: TitleKind }[] = [];
  lines.forEach((line, index) => {
    const kind = titleKind(line);
    if (kind) titles.push({ index, kind });
  });
  if (titles.length !== 1) return { kind: 'absent' };
  const titleIndex = titles[0]!.index;
  const newTitle = titles[0]!.kind === 'new';

  // Claude prints the asked-about folder on the first non-empty line after the
  // question. A wrapped/truncated path does not compare equal and fails closed.
  const folderLine = lines.slice(titleIndex + 1).find(candidate => candidate.trim());
  if (!folderLine) return { kind: 'absent' };
  if (folderLine.trim() !== context.workingDir) return { kind: 'absent' };

  // Bind the option rows to THIS title's tail so a title/folder from one frame
  // cannot be combined with options from another directory's frame.
  const rows = optionRows(lines.slice(titleIndex + 1));
  const home = context.workingDir === context.homeDir;

  // Ambiguous multiplicity (two of a label, or two highlighted rows) is unsafe.
  if (rows.yes.length > 1 || rows.no.length > 1
    || rows.selectedYes.length + rows.selectedNo.length > 1) {
    return { kind: 'absent' };
  }
  // A partially rendered dialog (one label not painted yet) is worth re-capturing.
  if (rows.yes.length !== 1 || rows.no.length !== 1) return { kind: 'wait' };

  const yes = rows.yes[0]!;
  const no = rows.no[0]!;
  const selectedYes = rows.selectedYes[0] ?? -1;
  const selectedNo = rows.selectedNo[0] ?? -1;
  const reversedNoFirst = newTitle && selectedNo === no && no + 1 === yes;

  if (selectedYes === yes) {
    // Post-Down capture proving Yes is highlighted on the same new dialog authorises Enter.
    if (context.phase === 'postDown') {
      return newTitle
        ? { kind: 'action', action: 'enter', home }
        : { kind: 'absent' };
    }
    // The new HOME form defaults to No; an early Yes before our Down may be the
    // operator's own move, so it must not unlock the initial Enter.
    if (home && newTitle) return { kind: 'hold' };
    return { kind: 'action', action: 'enter', home };
  }

  if (selectedNo === no) {
    if (context.phase === 'postDown') {
      // Our Down has not moved the highlight to Yes yet (slow repaint). Keep waiting.
      return { kind: 'wait' };
    }
    if (!newTitle) return { kind: 'hold' }; // legacy layout, explicit No choice
    if (reversedNoFirst) return { kind: 'action', action: 'down', home };
    // New title but the No/Yes pair is not the verified adjacent structure.
    return { kind: 'absent' };
  }

  // No highlight marker readable yet (colour-only / mid-repaint): re-capture.
  return { kind: 'wait' };
}
