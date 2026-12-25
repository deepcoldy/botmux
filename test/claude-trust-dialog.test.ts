import { describe, expect, it } from 'vitest';
import { inspectClaudeFolderTrustDialog, type ClaudeFolderTrustContext } from '../src/core/claude-trust-dialog.js';

const ORDINARY = [
  'Quick safety check: Is this a project you created or one you trust?',
  '  /workspace/repo',
  '❯ 1. Yes, I trust this folder',
  '  2. No, exit',
].join('\n');

// Captured shape from Claude Code 2.1.357: this build does NOT print the
// optional "This is your home folder" assurance used by older fixtures.
const HOME_NO = [
  '     Trust this folder?',
  '       /Users/macos',
  '     Files here can run code without asking. Learn more',
  '',
  '       ❯ No, exit',
  '         Yes, I trust this folder',
  '',
  '       enter to confirm · esc to cancel',
].join('\n');

const HOME_YES = HOME_NO.replace('❯ No, exit', '  No, exit').replace('  Yes, I trust this folder', '❯ Yes, I trust this folder');
const ordinaryInitial: ClaudeFolderTrustContext = {
  workingDir: '/workspace/repo', homeDir: '/Users/macos', phase: 'initial',
};
const homeInitial: ClaudeFolderTrustContext = {
  workingDir: '/Users/macos', homeDir: '/Users/macos', phase: 'initial',
};
const homePostDown: ClaudeFolderTrustContext = { ...homeInitial, phase: 'postDown' };

describe('inspectClaudeFolderTrustDialog', () => {
  it('authorises Enter for the ordinary Claude dialog only when Yes is selected', () => {
    expect(inspectClaudeFolderTrustDialog(ORDINARY, ordinaryInitial))
      .toEqual({ kind: 'action', action: 'enter', home: false });
    expect(inspectClaudeFolderTrustDialog(ORDINARY.replace('❯ 1. Yes', '  1. Yes').replace('  2. No', '❯ 2. No'), ordinaryInitial))
      .toEqual({ kind: 'hold' });
    expect(inspectClaudeFolderTrustDialog(ORDINARY.replace('❯ ', '  '), ordinaryInitial))
      .toEqual({ kind: 'wait' });
  });

  it('recognises the new non-home wording without confusing it with a stream chunk', () => {
    const screen = [
      'Trust this folder?',
      '/workspace/repo',
      '❯ Yes, I trust this folder',
      '  No, exit',
    ].join('\n');
    expect(inspectClaudeFolderTrustDialog(screen, ordinaryInitial))
      .toEqual({ kind: 'action', action: 'enter', home: false });
    expect(inspectClaudeFolderTrustDialog('Yes, I trust this folder', ordinaryInitial))
      .toEqual({ kind: 'absent' });
  });

  it('uses launch cwd/HOME facts for the real 2.1.357 home shape without optional assurance text', () => {
    expect(inspectClaudeFolderTrustDialog(HOME_NO, homeInitial))
      .toEqual({ kind: 'action', action: 'down', home: true });
    // A HOME Yes seen before our own Down may be the operator's move: hold.
    expect(inspectClaudeFolderTrustDialog(HOME_YES, homeInitial)).toEqual({ kind: 'hold' });
    expect(inspectClaudeFolderTrustDialog(HOME_YES, homePostDown))
      .toEqual({ kind: 'action', action: 'enter', home: true });
  });

  it('also accepts builds that include the home assurance, without depending on it', () => {
    const withAssurance = HOME_NO.replace(
      '     Files here can run code without asking. Learn more',
      '     This is your home folder, so Yes lasts for this session only.\n     Files here can run code without asking. Learn more',
    );
    expect(inspectClaudeFolderTrustDialog(withAssurance, homeInitial))
      .toEqual({ kind: 'action', action: 'down', home: true });
  });

  // Real Claude Code 2.1.357 capture in a NON-home directory (an empty dir and
  // a git repo both render this). The reversed No-first default is not
  // HOME-specific; gating Down on cwd===HOME would strand every normal folder.
  const NONHOME_REVERSED = [
    '     Trust this folder?',
    '       /workspace/repo',
    '     Files here can run code without asking. Learn more',
    '',
    '       ❯ No, exit',
    '         Yes, I trust this folder',
    '',
    '       enter to confirm · esc to cancel',
  ].join('\n');
  const nonHomeInitial: ClaudeFolderTrustContext = {
    workingDir: '/workspace/repo', homeDir: '/Users/macos', phase: 'initial',
  };
  const nonHomePostDown: ClaudeFolderTrustContext = { ...nonHomeInitial, phase: 'postDown' };
  const NONHOME_YES = NONHOME_REVERSED.replace('❯ No, exit', '  No, exit').replace('  Yes, I trust this folder', '❯ Yes, I trust this folder');

  it('navigates the reversed new dialog for a non-home folder and verifies Yes after Down', () => {
    expect(inspectClaudeFolderTrustDialog(NONHOME_REVERSED, nonHomeInitial))
      .toEqual({ kind: 'action', action: 'down', home: false });
    expect(inspectClaudeFolderTrustDialog(NONHOME_YES, nonHomePostDown))
      .toEqual({ kind: 'action', action: 'enter', home: false });
    // Post-Down while No is still highlighted means wait, not enter.
    expect(inspectClaudeFolderTrustDialog(NONHOME_REVERSED, nonHomePostDown)).toEqual({ kind: 'wait' });
    // A folder mismatch still fails closed.
    expect(inspectClaudeFolderTrustDialog(NONHOME_REVERSED.replace('/workspace/repo', '/workspace/other'), nonHomeInitial))
      .toEqual({ kind: 'absent' });
  });

  it('never authorises a post-Down Enter for a legacy or different directory dialog', () => {
    expect(inspectClaudeFolderTrustDialog(ORDINARY, { ...ordinaryInitial, phase: 'postDown' }))
      .toEqual({ kind: 'absent' });
    expect(inspectClaudeFolderTrustDialog(HOME_YES.replace('/Users/macos', '/Users/other'), homePostDown))
      .toEqual({ kind: 'absent' });
  });

  it('reads the selected row through tmux SGR colour sequences', () => {
    const ansi = HOME_NO
      .replace('❯ No, exit', '\x1b[36m❯\x1b[0m \x1b[1mNo, exit\x1b[0m')
      .replace('Trust this folder?', '\x1b[1mTrust this folder?\x1b[0m');
    expect(inspectClaudeFolderTrustDialog(ansi, homeInitial))
      .toEqual({ kind: 'action', action: 'down', home: true });
  });

  it('fails closed on a folder mismatch, broken adjacency, or ambiguous selection', () => {
    expect(inspectClaudeFolderTrustDialog(HOME_NO.replace('/Users/macos', '/Users/other'), homeInitial))
      .toEqual({ kind: 'absent' });
    expect(inspectClaudeFolderTrustDialog(HOME_NO.replace('       ❯ No, exit\n', '       ❯ No, exit\n\n'), homeInitial))
      .toEqual({ kind: 'absent' });
    expect(inspectClaudeFolderTrustDialog(`${HOME_NO}\n${HOME_YES}`, homeInitial)).toEqual({ kind: 'absent' });
    expect(inspectClaudeFolderTrustDialog('Tell Claude: Trust this folder? Yes, I trust this folder', homeInitial))
      .toEqual({ kind: 'absent' });
  });

  it('rejects a mixed viewport that stitches one folder title to another frame options', () => {
    const mixed = [
      'Trust this folder?',
      '/workspace/repo',
      'Trust this folder?',
      '/workspace/other',
      '❯ Yes, I trust this folder',
      '  No, exit',
    ].join('\n');
    expect(inspectClaudeFolderTrustDialog(mixed, ordinaryInitial)).toEqual({ kind: 'absent' });
    expect(inspectClaudeFolderTrustDialog(mixed, { ...ordinaryInitial, phase: 'postDown' }))
      .toEqual({ kind: 'absent' });
  });

  it('does not treat a selected No in the legacy dialog as navigable', () => {
    const no = ORDINARY.replace('❯ 1. Yes', '  1. Yes').replace('  2. No', '❯ 2. No');
    expect(inspectClaudeFolderTrustDialog(no, ordinaryInitial)).toEqual({ kind: 'hold' });
  });

  it('keeps the legacy default-Yes behaviour for a legacy HOME dialog', () => {
    const legacyHome = ORDINARY.replace('/workspace/repo', '/Users/macos');
    expect(inspectClaudeFolderTrustDialog(legacyHome, homeInitial))
      .toEqual({ kind: 'action', action: 'enter', home: true });
    expect(inspectClaudeFolderTrustDialog(legacyHome, homePostDown)).toEqual({ kind: 'absent' });
  });
});
