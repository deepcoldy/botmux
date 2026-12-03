import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudeCommandRecordMarker, createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import type { PtyHandle, WriteInputContext } from '../src/adapters/cli/types.js';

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
  async function submit(
    pty: PtyHandle, content = '<user_message>\n中文第一行\nsecond line\n</user_message>', context?: WriteInputContext,
  ) {
    vi.useFakeTimers();
    const pending = createClaudeCodeAdapter().writeInput(pty, content, context);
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

  it('issues one scoped frame and submit key, then accepts a delayed transcript passively', async () => {
    const pty = handle();
    const content = ['中文;', 'cafe\u0301\tline with a backslash \\', 'emoji 🙂'].join('\n');
    const events: string[] = [];
    const paste = vi.fn(() => { events.push('draft'); return true; });
    pty.sendSpecialKeys = vi.fn(() => {
      events.push('submit');
      setTimeout(() => {
        appendFileSync(pty.claudeJsonlPath!, JSON.stringify({
          type: 'queue-operation', operation: 'enqueue', content, timestamp: new Date().toISOString(),
        }) + '\n');
      }, 1300);
      return true;
    });
    vi.stubEnv('CLAUDE_CODE_SUBMIT_KEY', 'meta+enter');
    try {
      const result = await submit(pty, content, { claudeTmuxFramedDraft: {
        paste, current: () => true, submit: keys => pty.sendSpecialKeys!(...keys) !== false,
      } });
      expect(result?.submitted).not.toBe(false);
      expect(paste).toHaveBeenCalledExactlyOnceWith(content);
      expect(pty.sendText).not.toHaveBeenCalled();
      expect(pty.sendSpecialKeys).toHaveBeenCalledExactlyOnceWith('M-Enter');
      expect(events).toEqual(['draft', 'submit']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps controls out of framed drafts before attempting transport', async () => {
    const pty = handle();
    const content = 'literal\x1b[201~term';
    const paste = vi.fn(() => true);
    pty.sendSpecialKeys = vi.fn(() => {
      appendFileSync(pty.claudeJsonlPath!, JSON.stringify({
        type: 'queue-operation', operation: 'enqueue', content, timestamp: new Date().toISOString(),
      }) + '\n');
      return true;
    });
    const submitFramed = vi.fn(() => false);
    const result = await submit(pty, content, { claudeTmuxFramedDraft: { paste, current: () => true, submit: submitFramed } });
    expect(paste).not.toHaveBeenCalled();
    expect(submitFramed).not.toHaveBeenCalled();
    expect(pty.sendText).toHaveBeenCalledExactlyOnceWith(content);
    expect(result?.suppressDeferredComposerResubmit).toBeUndefined();
  });

  it.each(['ambiguous frame', 'stale before frame', 'stale after frame'] as const)(
    'retains late receipts without a second delivery after %s', async reason => {
      const pty = handle();
      const content = 'exact scoped draft 中文';
      let current = reason !== 'stale before frame';
      const paste = vi.fn(() => {
        if (reason === 'stale after frame') current = false;
        return reason !== 'ambiguous frame';
      });
      const submitFramed = vi.fn(() => false);
      const result = await submit(pty, content, { claudeTmuxFramedDraft: { paste, current: () => current, submit: submitFramed } });
      expect(result?.submitted).toBe(false);
      expect(result?.suppressDeferredComposerResubmit).toBe(true);
      expect(paste).toHaveBeenCalledTimes(reason === 'stale before frame' ? 0 : 1);
      expect(pty.sendText).not.toHaveBeenCalled();
      expect(pty.sendSpecialKeys).not.toHaveBeenCalled();
      expect(submitFramed).not.toHaveBeenCalled();
      appendFileSync(pty.claudeJsonlPath!, JSON.stringify({
        type: 'queue-operation', operation: 'enqueue', content, timestamp: new Date().toISOString(),
      }) + '\n');
      expect(result?.recheck?.()).toBe(true);
      expect(pty.sendSpecialKeys).not.toHaveBeenCalled();
    },
  );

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
