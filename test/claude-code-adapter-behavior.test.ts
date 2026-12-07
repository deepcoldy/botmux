import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudeCommandRecordMarker, createClaudeCodeAdapter, extractMessageContentForFingerprint, makeSubmitFingerprint } from '../src/adapters/cli/claude-code.js';
import { normaliseForFingerprint, normaliseTranscriptFingerprintCandidates } from '../src/services/claude-transcript.js';
import { unwrapClaudePastedContent } from '../src/utils/prompt-display-strip.js';
import { sessionTitleInput } from '../src/core/session-title-content.js';
import type { PtyHandle } from '../src/adapters/cli/types.js';

const tempDirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('claudeCommandRecordMarker & commandExecutionProbe', () => {
  function transcriptFile(): string {
    const dir = mkdtempSync(join(tmpdir(), 'claude-probe-'));
    tempDirs.push(dir);
    const path = join(dir, 'projects', 'p', 'sid.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    return path;
  }
  const userLine = (content: string) => `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`;

  it('derives markers from slash command tokens and ignores non-commands', () => {
    expect(claudeCommandRecordMarker('/effort xhigh')).toBe('<command-name>/effort</command-name>');
    expect(claudeCommandRecordMarker('  /plugin:do-thing arg  ')).toBe('<command-name>/plugin:do-thing</command-name>');
    expect(claudeCommandRecordMarker('effort xhigh')).toBeUndefined();
    expect(claudeCommandRecordMarker('/')).toBeUndefined();
    expect(claudeCommandRecordMarker('/eff"ort')).toBeUndefined();
  });

  it('confirms only post-baseline records of the target command across resumed and fresh transcripts', () => {
    const adapter = createClaudeCodeAdapter();
    const path = transcriptFile();
    appendFileSync(path, userLine('<command-name>/effort</command-name>\n<command-args>high</command-args>'));
    const probe = adapter.commandExecutionProbe!({ write: () => {}, claudeJsonlPath: path }, '/effort xhigh');
    expect(probe).toBeTypeOf('function');
    expect(probe!()).toBe(false);
    appendFileSync(path, userLine('hello'));
    appendFileSync(path, userLine('<command-name>/model</command-name>'));
    expect(probe!()).toBe(false);
    appendFileSync(path, userLine('<command-name>/effort</command-name>\n<command-args>xhigh</command-args>'));
    expect(probe!()).toBe(true);

    const freshPath = transcriptFile();
    const freshProbe = adapter.commandExecutionProbe!({ write: () => {}, claudeJsonlPath: freshPath }, '/effort xhigh');
    expect(freshProbe!()).toBe(false);
    appendFileSync(freshPath, userLine('<command-name>/effort</command-name>'));
    expect(freshProbe!()).toBe(true);

    expect(adapter.commandExecutionProbe!({ write: () => {} }, '/effort xhigh')).toBeUndefined();
    expect(adapter.commandExecutionProbe!({ write: () => {}, claudeJsonlPath: transcriptFile() }, 'effort')).toBeUndefined();
  });
});

describe('Claude submission transport acceptance', () => {
  function handle(): PtyHandle {
    const root = mkdtempSync(join(tmpdir(), 'claude-submit-'));
    tempDirs.push(root);
    const project = join(root, 'projects', 'project');
    mkdirSync(project, { recursive: true });
    const file = join(project, 'session.jsonl');
    writeFileSync(file, '');
    return { write: vi.fn(), sendText: vi.fn(), sendSpecialKeys: vi.fn(), claudeJsonlPath: file };
  }
  async function submit(pty: PtyHandle, content = '<user_message>\n中文第一行\nsecond line\n</user_message>') {
    vi.useFakeTimers();
    const pending = createClaudeCodeAdapter().writeInput(pty, content);
    await vi.runAllTimersAsync();
    return pending;
  }

  it('preserves multiline payload in one explicit paste and verifies queued input', async () => {
    const pty = handle();
    const content = '<user_message>\n中文 first\nsecond\\line\n</user_message>';
    pty.sendBracketedPaste = vi.fn(() => true);
    pty.sendSpecialKeys = vi.fn(() => {
      appendFileSync(pty.claudeJsonlPath!, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content, timestamp: new Date().toISOString() }) + '\n');
      return true;
    });
    const result = await submit(pty, content);
    expect(result?.submitted).not.toBe(false);
    expect(pty.sendBracketedPaste).toHaveBeenCalledExactlyOnceWith(content);
    expect(pty.sendText).not.toHaveBeenCalled();
    expect(pty.sendSpecialKeys).toHaveBeenCalledExactlyOnceWith('Enter');
  });

  it.each(['paste', 'text', 'newline', 'submit', 'raw'] as const)('stops additional input after ambiguous %s failure', async stage => {
    const pty = handle();
    if (stage === 'paste') pty.sendBracketedPaste = vi.fn(() => false);
    if (stage === 'text') pty.sendText = vi.fn(() => false);
    if (stage === 'newline') pty.sendSpecialKeys = vi.fn(() => false);
    if (stage === 'submit') { pty.sendBracketedPaste = vi.fn(() => true); pty.sendSpecialKeys = vi.fn(() => false); }
    if (stage === 'raw') { delete pty.sendText; delete pty.sendSpecialKeys; pty.write = vi.fn(() => false); }
    const result = await submit(pty);
    expect(result?.submitted).toBe(false);
    if (stage === 'paste' || stage === 'text') expect(pty.sendSpecialKeys).not.toHaveBeenCalled();
    if (stage === 'newline' || stage === 'submit') expect(pty.sendSpecialKeys).toHaveBeenCalledTimes(1);
    if (stage === 'raw') expect(pty.write).toHaveBeenCalledTimes(1);
    expect(result?.recheck).toBeTypeOf('function');
  });

  it('confirms late full receipts while rejecting partial prefixes and unrelated substrings', async () => {
    const p1 = handle();
    p1.sendBracketedPaste = vi.fn(() => true); p1.sendSpecialKeys = vi.fn(() => false);
    const r1 = await submit(p1, 'late receipt');
    appendFileSync(p1.claudeJsonlPath!, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: 'late receipt', timestamp: new Date().toISOString() }) + '\n');
    expect(r1?.recheck?.()).toBe(true);
    expect(p1.sendSpecialKeys).toHaveBeenCalledTimes(1);

    const p2 = handle();
    const fullPayload = 'abcdefghijklmnopqrstuvwxyz0123456789--TAIL-MUST-NOT-BE-DROPPED';
    p2.sendBracketedPaste = vi.fn(() => true); p2.sendSpecialKeys = vi.fn(() => false);
    const r2 = await submit(p2, `<user_message>\n${fullPayload}\n</user_message>`);
    appendFileSync(p2.claudeJsonlPath!, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: fullPayload.slice(0, 30) } }) + '\n');
    expect(r2?.recheck?.()).toBe(false);
    appendFileSync(p2.claudeJsonlPath!, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: fullPayload } }) + '\n');
    expect(r2?.recheck?.()).toBe(true);

    const p3 = handle();
    p3.sendBracketedPaste = vi.fn(() => true); p3.sendSpecialKeys = vi.fn(() => false);
    const r3 = await submit(p3, 'ok');
    appendFileSync(p3.claudeJsonlPath!, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'do not click ok yet; abort the deployment first' } }) + '\n');
    expect(r3?.recheck?.()).toBe(false);
    appendFileSync(p3.claudeJsonlPath!, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'ok' } }) + '\n');
    expect(r3?.recheck?.()).toBe(true);
  });

  it('delivers standalone @Claude dispatch multiline payload in one paste and confirms <pasted_content> receipts', async () => {
    const dispatchPrompt = [
      '<role context="team" chat_id="oc_test">Lead</role>',
      '',
      '[来自 antigravity 的 @mention]',
      '@Claude',
      '',
      '请按 Skill grounded-review 审查 PR #1585',
      '背景：',
      '- 第 1 项\\反斜杠',
    ].join('\n');

    const pty = handle();
    pty.sendBracketedPaste = vi.fn(() => true);
    pty.sendSpecialKeys = vi.fn(() => false);
    const pending = await submit(pty, dispatchPrompt);
    expect(pty.sendBracketedPaste).toHaveBeenCalledExactlyOnceWith(dispatchPrompt);
    expect(pty.sendText).not.toHaveBeenCalled();

    // Negative checks before the real record lands: different body or prefix inside <pasted_content> stays false.
    const wrongPasted = `\n\n<pasted_content id="0021">\n@Claude\n\nunrelated body\n</pasted_content id="0021">\n`;
    appendFileSync(pty.claudeJsonlPath!, JSON.stringify({
      type: 'user',
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: wrongPasted },
    }) + '\n');
    expect(pending?.recheck?.()).toBe(false);

    const prefixOnlyPasted = `<pasted_content id="0023">\n${dispatchPrompt.slice(0, dispatchPrompt.indexOf('背景'))}\n</pasted_content id="0023">`;
    appendFileSync(pty.claudeJsonlPath!, JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
      content: prefixOnlyPasted,
      timestamp: new Date().toISOString(),
    }) + '\n');
    expect(pending?.recheck?.()).toBe(false);

    const pastedRecord = `\n\n<pasted_content id="0022">\n${dispatchPrompt}\n</pasted_content id="0022">\n`;
    appendFileSync(pty.claudeJsonlPath!, JSON.stringify({
      type: 'user',
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: pastedRecord },
    }) + '\n');
    expect(pending?.recheck?.()).toBe(true);
    expect(extractMessageContentForFingerprint(pastedRecord)).toBe(extractMessageContentForFingerprint(dispatchPrompt));
    expect(normaliseTranscriptFingerprintCandidates(pastedRecord)).toEqual(normaliseTranscriptFingerprintCandidates(dispatchPrompt));
    expect(sessionTitleInput(pastedRecord, [{ name: 'Claude' }]).text).toBe('请按 Skill grounded-review 审查 PR #1585 背景： - 第 1 项\\反斜杠');

    // Busy queue-operation enqueue wrapped in <pasted_content> also confirms on a fresh handle.
    const busyPty = handle();
    busyPty.sendBracketedPaste = vi.fn(() => true);
    busyPty.sendSpecialKeys = vi.fn(() => false);
    const busyPending = await submit(busyPty, dispatchPrompt);
    appendFileSync(busyPty.claudeJsonlPath!, JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
      content: `<pasted_content id="6b5a">\n${dispatchPrompt}\n</pasted_content id="6b5a">`,
      timestamp: new Date().toISOString(),
    }) + '\n');
    expect(busyPending?.recheck?.()).toBe(true);

    // Stacked pasted_content blocks must NOT unwrap mismatched outer ids.
    const stacked = '<pasted_content id="1">\nfirst\n</pasted_content id="1">\n\n<pasted_content id="2">\nsecond\n</pasted_content id="2">';
    expect(unwrapClaudePastedContent(stacked)).toBe(stacked);

    // Whitespace-collapsed transcript candidates still strip stacked Lark metadata headers.
    const stackedHeaderPrompt = [
      '<role context="team" chat_id="oc_test">Lead</role>',
      '',
      '[用户引用了消息 om_ref123]',
      '[来自 antigravity 的 @mention]',
      '@Claude 请看这条跟进',
    ].join('\n');
    const collapsedTranscript = normaliseForFingerprint(stackedHeaderPrompt);
    expect(extractMessageContentForFingerprint(collapsedTranscript)).toBe('@Claude 请看这条跟进');
    expect(makeSubmitFingerprint(stackedHeaderPrompt)).toBe('@Claude 请看这条跟进'.slice(0, 30));
  });
});

describe('claude buildArgs — per-bot settingsEnv promotion', () => {
  const BASE = { sessionId: 'S1', resume: false, botName: 'B', botOpenId: 'ou_x', locale: 'zh' as const };
  const SECRET_ENV = {
    ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
    ANTHROPIC_AUTH_TOKEN: 'sk-test-should-not-appear-in-argv',
    ANTHROPIC_MODEL: 'deepseek-flash',
  };
  const settingsFlagValue = (args: string[]) => {
    const i = args.indexOf('--settings');
    return i >= 0 ? args[i + 1] : undefined;
  };

  it('writes env into a 0600 settings file without argv leak, and handles inline/missing-path/disableCliBypass forms', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-ls-'));
    tempDirs.push(dir);
    const file = join(dir, 'nested', 'botmux-launch-settings.json');
    const args = createClaudeCodeAdapter().buildArgs({ ...BASE, settingsEnv: SECRET_ENV, settingsFilePath: file });
    expect(settingsFlagValue(args)).toBe(file);
    for (const a of args) expect(a).not.toContain('sk-test-should-not-appear-in-argv');
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const written = JSON.parse(readFileSync(file, 'utf-8'));
    expect(written.env).toEqual(SECRET_ENV);
    expect(written.skipDangerousModePermissionPrompt).toBe(true);
    expect(written.permissions).toEqual({ defaultMode: 'bypassPermissions' });

    const inlineArgs = createClaudeCodeAdapter().buildArgs({ ...BASE });
    const inlineParsed = JSON.parse(settingsFlagValue(inlineArgs)!);
    expect(inlineParsed.skipDangerousModePermissionPrompt).toBe(true);
    expect(inlineParsed.env).toBeUndefined();

    const noPathArgs = createClaudeCodeAdapter().buildArgs({ ...BASE, settingsEnv: SECRET_ENV });
    expect(settingsFlagValue(noPathArgs)).toBeUndefined();
    for (const a of noPathArgs) expect(a).not.toContain('sk-test-should-not-appear-in-argv');

    const fileNoBypass = join(dir, 'no-bypass.json');
    const noBypassArgs = createClaudeCodeAdapter().buildArgs({
      ...BASE, disableCliBypass: true, settingsEnv: SECRET_ENV, settingsFilePath: fileNoBypass,
    });
    expect(settingsFlagValue(noBypassArgs)).toBe(fileNoBypass);
    const writtenNoBypass = JSON.parse(readFileSync(fileNoBypass, 'utf-8'));
    expect(writtenNoBypass.env).toEqual(SECRET_ENV);
    expect(writtenNoBypass.permissions).toBeUndefined();
  });
});
