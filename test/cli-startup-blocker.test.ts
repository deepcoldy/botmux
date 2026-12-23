/**
 * Screens on which a freshly spawned CLI waits for a human before opening its
 * composer. Fixtures are real `tmux capture-pane -p` captures (trailing blanks
 * trimmed): the Grok trust dialog is the exact screen of the 2026-10-24 stall
 * (Grok Build 1.0.67 in /root/ec-apply-access), reproduced with an isolated
 * GROK_HOME.
 * `*.tmux-e.ansi` are `capture-pane -e -p` captures of the same dialogs — the
 * form the default tmux backend actually hands the worker.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { codexRestrictedGateOptionPresent, codexRestrictedGateReadyToConfirm, detectCliStartupBlocker, isCodexRestrictedFolderGateScreen, startupBlockerKey } from '../src/core/cli-startup-blocker.js';

const fixture = (name: string) => readFileSync(join(process.cwd(), 'test/fixtures/startup-blockers', name), 'utf-8');

describe('detectCliStartupBlocker', () => {
  it('requires both OpenCode 2 release notes dialog lines, even with a visible footer', () => {
    const title = "    What's new in 2.5.1                          esc";
    const prompt = '    shift+tab agents  ctrl+p commands';
    expect(detectCliStartupBlocker([title, prompt, '    ok  enter'].join('\n'))).toEqual({
      kind: 'update', rule: 'opencode2-release-highlights',
    });
    expect(detectCliStartupBlocker([title, prompt].join('\n'))).toBeNull();
    expect(detectCliStartupBlocker(['See ' + title, '    ok  enter'].join('\n'))).toBeNull();
  });

  it('recognizes the Grok folder-trust dialog and the folder it asks about', () => {
    expect(detectCliStartupBlocker(fixture('grok-1.0.67-folder-trust.txt'))).toEqual({
      kind: 'folder_trust',
      rule: 'grok-folder-trust',
      folder: '/root/ec-apply-access',
    });
  });

  it('recognizes the Grok browser sign-in screen', () => {
    expect(detectCliStartupBlocker(fixture('grok-1.0.70-login.txt'))).toEqual({
      kind: 'login',
      rule: 'grok-browser-sign-in',
    });
  });

  it('recognizes the Grok trust dialog as the default tmux backend captures it (capture-pane -e)', () => {
    // Production reads TmuxPipeBackend.captureViewport(): SGR codes open the
    // lines and sit right before the option text.
    expect(detectCliStartupBlocker(fixture('grok-1.0.70-folder-trust.tmux-e.ansi'))).toEqual({
      kind: 'folder_trust',
      rule: 'grok-folder-trust',
      folder: '/root/ec-apply-access',
    });
  });

  it('recognizes the two one-time Claude Code questions that run before its SessionStart hooks', () => {
    // Claude Code 2.1.310 under an isolated HOME whose ANTHROPIC_API_KEY was
    // never answered, started with bypass permissions like every Botmux spawn.
    for (const suffix of ['txt', 'tmux-e.ansi']) {
      expect(detectCliStartupBlocker(fixture(`claude-2.1.310-custom-api-key.${suffix}`))).toEqual({
        kind: 'api_key',
        rule: 'claude-custom-api-key',
      });
      expect(detectCliStartupBlocker(fixture(`claude-2.1.310-auto-mode-offer.${suffix}`))).toEqual({
        kind: 'permission_mode',
        rule: 'claude-auto-mode-default-offer',
      });
    }
  });

  it('classifies both Claude folder-trust wordings as Claude, including the reversed home dialog', () => {
    const legacy = [
      'Quick safety check: Is this a project you created or one you trust?',
      '❯ 1. Yes, I trust this folder',
      '  2. No, exit',
    ].join('\n');
    const home = [
      'Trust this folder?',
      '/Users/macos',
      'This is your home folder, so Yes lasts for this session only.',
      '❯ No, exit',
      '  Yes, I trust this folder',
    ].join('\n');
    for (const screen of [legacy, home]) {
      expect(detectCliStartupBlocker(screen, 'claude-code')).toEqual({ kind: 'folder_trust', rule: 'claude-folder-trust' });
    }
  });

  it('disambiguates identical Claude and Antigravity trust wording by the actual CLI', () => {
    const screen = [
      'Trust this folder?',
      '/workspace/repo',
      '❯ Yes, I trust this folder',
      '  No, exit',
    ].join('\n');
    expect(detectCliStartupBlocker(screen, 'claude-code')).toEqual({ kind: 'folder_trust', rule: 'claude-folder-trust' });
    expect(detectCliStartupBlocker(screen, 'antigravity')).toEqual({ kind: 'folder_trust', rule: 'antigravity-folder-trust' });
    expect(detectCliStartupBlocker(screen)).toBeNull();
  });

  it('attributes both trust wordings to every Claude-family fork including Relay', () => {
    const legacy = [
      'Quick safety check: Is this a project you created or one you trust?',
      '❯ 1. Yes, I trust this folder',
      '  2. No, exit',
    ].join('\n');
    const modern = [
      'Trust this folder?',
      '/workspace/repo',
      '❯ No, exit',
      '  Yes, I trust this folder',
    ].join('\n');
    for (const cliId of ['claude-code', 'seed', 'genius', 'relay']) {
      expect(detectCliStartupBlocker(legacy, cliId)?.rule, cliId).toBe('claude-folder-trust');
      expect(detectCliStartupBlocker(modern, cliId)?.rule, cliId).toBe('claude-folder-trust');
    }
    // A CLI id that is not in either allowlist must not be claimed as Claude.
    expect(detectCliStartupBlocker(modern, 'some-other-cli')).toBeNull();
  });

  it('does not fire on the Claude Code composer those questions lead to', () => {
    expect(detectCliStartupBlocker(fixture('claude-2.1.310-composer.txt'))).toBeNull();
  });

  it('does not fire on a ready Grok composer', () => {
    expect(detectCliStartupBlocker(fixture('grok-1.0.70-composer.txt'))).toBeNull();
  });

  it('does not fire on prose that merely quotes the question', () => {
    const conversation = [
      '  ╭──────────────────────────────────────────╮',
      '  │ 启动时弹出「Do you trust the contents of this directory? /root/ec-apply-access」确认框，',
      '  │ 不选就不进对话。选项是 Yes, proceed / No, quit。',
      '  ╰──────────────────────────────────────────╯',
      '  │ ❯ ',
    ].join('\n');
    expect(detectCliStartupBlocker(conversation)).toBeNull();
    expect(detectCliStartupBlocker('')).toBeNull();
  });

  it('does not fire on a transcript that quotes every known dialog mid-sentence', () => {
    // E.g. a resumed session whose history discusses these very dialogs.
    const transcript = [
      '  ⏺ 盘点结果：Grok 问 "Do you trust the contents of this directory?"，选项是 Yes, proceed 和 No, quit；',
      '    Claude 是 "Quick safety check: Is this a project you created or one you trust?" 加 Yes, I trust this folder；',
      '    agy 是 Trust this folder? 加 Yes, I trust this folder；Cursor 会显示 Workspace Trust Required 和 Trust this workspace；',
      '    Codex 用 Trust and continue / Yes, continue；Pi 是 Trust project folder? / Do not trust；',
      '    登录屏有 Approve in your browser to finish signing in. Waiting for approval…、Select login method: 和',
      '    Claude account with subscription、Sign in with ChatGPT / Provide your own API key、Welcome to TRAE CLI /',
      '    Sign in with a Personal Access Token、Press any key to log in...；',
      '    升级框有 Kimi Code Update Available / Install update now / Continue with',
      '    current version、Update available! / Skip until next version、MTR 的 A new release v0.4.12 is available.',
      '    Would you like to update now?；还有 Bypass Permissions mode 下的 Yes, I accept；',
      '    Claude 首启会问 Detected a custom API key in your environment，接着 Do you want to use this API key? 默认 No (recommended)；',
      '    再问 Make auto mode your default permission mode? 选项 Yes, set auto mode as my default permission mode 和 No, keep bypass permissions。',
      '  ╭──────────────────────────────────────────╮',
      '  │ ❯                                        │',
      '  ╰──────────────────────────────────────────╯',
    ].join('\n');
    expect(detectCliStartupBlocker(transcript)).toBeNull();
  });

  it('keys notify-once bookkeeping by kind and folder', () => {
    const blocker = detectCliStartupBlocker(fixture('grok-1.0.67-folder-trust.txt'))!;
    expect(startupBlockerKey(blocker)).toBe('folder_trust:/root/ec-apply-access');
    expect(startupBlockerKey({ kind: 'login', rule: 'x' })).toBe('login:');
  });

  it('classifies the Codex 0.177 explicit-untrusted gate as folder_restricted', () => {
    expect(detectCliStartupBlocker(fixture('codex-0.177-folder-access-restricted.txt'))).toEqual({
      kind: 'folder_restricted',
      rule: 'codex-folder-access-restricted',
    });
    // The older Yes/continue dialog must stay folder_trust, not folder_restricted.
    const oldDialog = readFileSync(join(process.cwd(), 'test/fixtures/stuck-pages/traex-0.213.1-folder-trust.txt'), 'utf-8');
    expect(detectCliStartupBlocker(oldDialog)?.kind).toBe('folder_trust');
  });
});

describe('isCodexRestrictedFolderGateScreen', () => {
  it('recognizes the Codex 0.177 "Folder access / Open restricted" gate', () => {
    expect(isCodexRestrictedFolderGateScreen(fixture('codex-0.177-folder-access-restricted.txt'))).toBe(true);
  });

  it('recognizes it through SGR colour codes from capture-pane -e', () => {
    const ansi = [
      '\x1b[2m  Folder access\x1b[0m',
      '\x1b[36m›\x1b[0m \x1b[1m1. Open restricted\x1b[0m',
      '  2. Back to Agent Command Center',
    ].join('\n');
    expect(isCodexRestrictedFolderGateScreen(ansi)).toBe(true);
  });

  it('does not mistake the older "Folder access / Yes, continue" dialog for the restricted gate', () => {
    // Same "Folder access" title, different default row (traex-0.213 fixture).
    const oldDialog = readFileSync(join(process.cwd(), 'test/fixtures/stuck-pages/traex-0.213.1-folder-trust.txt'), 'utf-8');
    expect(oldDialog).toContain('Folder access');
    expect(isCodexRestrictedFolderGateScreen(oldDialog)).toBe(false);
  });

  it('does not fire on a ready composer or on prose quoting the gate', () => {
    expect(isCodexRestrictedFolderGateScreen('› Ask Codex to do anything\nGPT-6.3 default · /workspace/repo')).toBe(false);
    const prose = 'If you see "Folder access" choose "Open restricted" to keep the folder untrusted.';
    expect(isCodexRestrictedFolderGateScreen(prose)).toBe(false);
    expect(isCodexRestrictedFolderGateScreen('')).toBe(false);
  });

  it('matches the option row alone, including when a PTY chunk splits title from option', () => {
    const optionChunk = '\x1b[?25l\r\n  \x1b[36m›\x1b[0m \x1b[1m1. Open restricted\x1b[0m\r\n';
    expect(codexRestrictedGateOptionPresent(optionChunk)).toBe(true);
    // The older dialog's "Yes, continue" row must not trigger the restricted Enter.
    expect(codexRestrictedGateOptionPresent('  › 1. Yes, continue\r\n')).toBe(false);
    // The label must be a dialog line start; mid-sentence prose does not match.
    expect(codexRestrictedGateOptionPresent('you can choose Open restricted later')).toBe(false);
  });

  it('authorises the Enter only when Open restricted is the highlighted default of the full gate', () => {
    expect(codexRestrictedGateReadyToConfirm(fixture('codex-0.177-folder-access-restricted.txt'))).toBe(true);
    expect(codexRestrictedGateReadyToConfirm(
      '\x1b[36m›\x1b[0m \x1b[1m1. Open restricted\x1b[0m',
    )).toBe(false); // missing title + trust assurance
    // Dangerous variant: Open restricted is unhighlighted option 2; Enter would
    // confirm the highlighted "Trust and continue" row.
    const inverted = [
      'Folder access',
      '› 1. Trust and continue',
      '  2. Open restricted',
      'Opening will not change saved trust.',
    ].join('\n');
    expect(codexRestrictedGateReadyToConfirm(inverted)).toBe(false);
    // Same for an unhighlighted option 1 without the selection marker.
    expect(codexRestrictedGateReadyToConfirm([
      'Folder access',
      '1. Open restricted',
      'Opening will not change saved trust.',
    ].join('\n'))).toBe(false);
  });

  it.each([80, 40])('authorises and classifies the gate when the assurance wraps at %i columns', width => {
    const screen = fixture(`codex-0.177-folder-access-restricted-w${width}.txt`);
    // Real codex 0.177.4 captures at narrow widths wrap the assurance sentence
    // ("…saved / trust." at 80, "Opening / will not…" at 40). A literal-space
    // match missed both the key authorisation and the blocker card.
    expect(screen).toMatch(/Opening\s+will\s+not\s+change\s+saved\s+trust\./);
    expect(codexRestrictedGateReadyToConfirm(screen)).toBe(true);
    expect(detectCliStartupBlocker(screen)).toEqual({
      kind: 'folder_restricted',
      rule: 'codex-folder-access-restricted',
    });
  });
});
