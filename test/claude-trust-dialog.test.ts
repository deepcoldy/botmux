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
    expect(inspectClaudeFolderTrustDialog(ORDINARY, ordinaryInitial)).toEqual({ action: 'enter', home: false });
    expect(inspectClaudeFolderTrustDialog(ORDINARY.replace('❯ 1. Yes', '  1. Yes').replace('  2. No', '❯ 2. No'), ordinaryInitial)).toBeNull();
    expect(inspectClaudeFolderTrustDialog(ORDINARY.replace('❯ ', '  '), ordinaryInitial)).toBeNull();
  });

  it('recognises the new non-home wording without confusing it with a stream chunk', () => {
    const screen = [
      'Trust this folder?',
      '/workspace/repo',
      '❯ Yes, I trust this folder',
      '  No, exit',
    ].join('\n');
    expect(inspectClaudeFolderTrustDialog(screen, ordinaryInitial)).toEqual({ action: 'enter', home: false });
    expect(inspectClaudeFolderTrustDialog('Yes, I trust this folder', ordinaryInitial)).toBeNull();
  });

  it('uses launch cwd/HOME facts for the real 2.1.357 home shape without optional assurance text', () => {
    expect(inspectClaudeFolderTrustDialog(HOME_NO, homeInitial)).toEqual({ action: 'down', home: true });
    // A HOME Yes seen before our own Down may be the operator's move, not proof
    // of the reversed default. It must not unlock the initial Enter branch.
    expect(inspectClaudeFolderTrustDialog(HOME_YES, homeInitial)).toBeNull();
    expect(inspectClaudeFolderTrustDialog(HOME_YES, homePostDown)).toEqual({ action: 'enter', home: true });
  });

  it('also accepts builds that include the home assurance, without depending on it', () => {
    const withAssurance = HOME_NO.replace(
      '     Files here can run code without asking. Learn more',
      '     This is your home folder, so Yes lasts for this session only.\n     Files here can run code without asking. Learn more',
    );
    expect(inspectClaudeFolderTrustDialog(withAssurance, homeInitial)).toEqual({ action: 'down', home: true });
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
    expect(inspectClaudeFolderTrustDialog(NONHOME_REVERSED, nonHomeInitial)).toEqual({ action: 'down', home: false });
    expect(inspectClaudeFolderTrustDialog(NONHOME_YES, nonHomePostDown)).toEqual({ action: 'enter', home: false });
    // Post-Down must not confirm while No is still highlighted.
    expect(inspectClaudeFolderTrustDialog(NONHOME_REVERSED, nonHomePostDown)).toBeNull();
    // A folder mismatch still fails closed.
    expect(inspectClaudeFolderTrustDialog(NONHOME_REVERSED.replace('/workspace/repo', '/workspace/other'), nonHomeInitial)).toBeNull();
  });

  it('never authorises a post-Down Enter for a different ordinary-directory dialog', () => {
    expect(inspectClaudeFolderTrustDialog(ORDINARY, { ...ordinaryInitial, phase: 'postDown' })).toBeNull();
    expect(inspectClaudeFolderTrustDialog(HOME_YES.replace('/Users/macos', '/Users/other'), homePostDown)).toBeNull();
  });

  it('reads the selected row through tmux SGR colour sequences', () => {
    const ansi = HOME_NO
      .replace('❯ No, exit', '\x1b[36m❯\x1b[0m \x1b[1mNo, exit\x1b[0m')
      .replace('Trust this folder?', '\x1b[1mTrust this folder?\x1b[0m');
    expect(inspectClaudeFolderTrustDialog(ansi, homeInitial)).toEqual({ action: 'down', home: true });
  });

  it('fails closed on a folder mismatch, broken adjacency, or ambiguous selection', () => {
    expect(inspectClaudeFolderTrustDialog(HOME_NO.replace('/Users/macos', '/Users/other'), homeInitial)).toBeNull();
    expect(inspectClaudeFolderTrustDialog(HOME_NO.replace('       ❯ No, exit\n', '       ❯ No, exit\n\n'), homeInitial)).toBeNull();
    expect(inspectClaudeFolderTrustDialog(`${HOME_NO}\n${HOME_YES}`, homeInitial)).toBeNull();
    expect(inspectClaudeFolderTrustDialog('Tell Claude: Trust this folder? Yes, I trust this folder', homeInitial)).toBeNull();
  });

  it('does not treat a selected No in the legacy dialog as navigable', () => {
    const no = ORDINARY.replace('❯ 1. Yes', '  1. Yes').replace('  2. No', '❯ 2. No');
    expect(inspectClaudeFolderTrustDialog(no, ordinaryInitial)).toBeNull();
  });

  it('keeps the legacy default-Yes behaviour for a legacy HOME dialog', () => {
    const legacyHome = ORDINARY.replace('/workspace/repo', '/Users/macos');
    expect(inspectClaudeFolderTrustDialog(legacyHome, homeInitial)).toEqual({ action: 'enter', home: true });
    expect(inspectClaudeFolderTrustDialog(legacyHome, homePostDown)).toBeNull();
  });
});
