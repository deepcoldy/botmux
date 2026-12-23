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

export interface ClaudeFolderTrustInspection {
  action: 'enter' | 'down';
  home: boolean;
}

const CLAUDE_LEGACY_TITLE = /^[ \t│┃]*Quick safety check: Is this a project you created or one you trust\?[ \t]*$/;
const CLAUDE_NEW_TITLE = /^[ \t│┃]*Trust this folder\?[ \t]*$/;
const OPTION_ROW = /^[ \t│┃]*(❯)?[ \t]*(?:\d+[.)][ \t]*)?(Yes, I trust this folder|No, exit)[ \t]*$/;

interface OptionRows {
  yes: number;
  no: number;
  selectedYes: number;
  selectedNo: number;
}

/** Locate exactly one Yes/No pair in the authoritative viewport. Multiple
 *  frames or multiple highlighted rows are ambiguous and therefore unsafe. */
function optionRows(lines: readonly string[]): OptionRows | null {
  const yes: number[] = [];
  const no: number[] = [];
  const selectedYes: number[] = [];
  const selectedNo: number[] = [];
  for (const [index, line] of lines.entries()) {
    const match = OPTION_ROW.exec(line);
    if (!match) continue;
    const target = match[2] === 'Yes, I trust this folder' ? yes : no;
    target.push(index);
    if (match[1]) (target === yes ? selectedYes : selectedNo).push(index);
  }
  if (yes.length !== 1 || no.length !== 1 || selectedYes.length + selectedNo.length > 1) return null;
  return {
    yes: yes[0]!,
    no: no[0]!,
    selectedYes: selectedYes[0] ?? -1,
    selectedNo: selectedNo[0] ?? -1,
  };
}

function dialogShape(lines: readonly string[]): { folder: string; newTitle: boolean } | null {
  for (const [index, line] of lines.entries()) {
    const newTitle = CLAUDE_NEW_TITLE.test(line);
    if (!newTitle && !CLAUDE_LEGACY_TITLE.test(line)) continue;
    // Claude prints the asked-about folder on the first non-empty line after
    // the question. A wrapped/truncated path does not compare equal and thus
    // fails closed instead of authorising a key from an unverified folder.
    const folderLine = lines.slice(index + 1).find(candidate => candidate.trim());
    if (!folderLine) return null;
    return { folder: folderLine.trim(), newTitle };
  }
  return null;
}

/**
 * Inspect the CURRENT terminal viewport before Botmux presses a key in Claude
 * Code's folder-trust dialog. PTY chunks only arm a delayed check; they never
 * authorise input themselves. Folder identity comes from the actual launch cwd
 * and HOME, not from the "This is your home folder" line (absent in real builds
 * such as 2.1.357). Every other shape fails closed.
 */
export function inspectClaudeFolderTrustDialog(
  rawScreen: string,
  context: ClaudeFolderTrustContext,
): ClaudeFolderTrustInspection | null {
  const screen = stripAnsiScreenText(rawScreen ?? '');
  if (!screen || !context.workingDir || !context.homeDir) return null;
  const lines = screen.split(/\r?\n/);
  const shape = dialogShape(lines);
  if (!shape || shape.folder !== context.workingDir) return null;
  const rows = optionRows(lines);
  if (!rows) return null;
  const home = context.workingDir === context.homeDir;

  if (context.phase === 'postDown') {
    // The post-Down capture must prove Yes is highlighted on this exact folder
    // and title. The reversed No-first form is not HOME-specific in 2.1.357.
    return shape.newTitle && rows.selectedYes === rows.yes
      ? { action: 'enter', home }
      : null;
  }
  if (rows.selectedYes === rows.yes) {
    // The legacy dialog keeps its original default-Yes behaviour. The new HOME
    // form is different: an early Yes may be the operator's own move, so only a
    // selection verified after our Down can authorise Enter.
    if (home && shape.newTitle) return null;
    return { action: 'enter', home };
  }
  // Claude Code 2.1.357 renders the new "Trust this folder?" form with "No,
  // exit" first and highlighted for every folder (empty dir, git repo and $HOME
  // alike). The adjacency + selection guards identify that reversed shape, so
  // HOME identity is not what authorises the Down; the post-Down Yes recheck is.
  if (shape.newTitle && rows.selectedNo === rows.no && rows.no + 1 === rows.yes) {
    return { action: 'down', home };
  }
  return null;
}
