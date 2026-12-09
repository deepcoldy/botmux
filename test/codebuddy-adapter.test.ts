import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  codebuddyProjectKey,
  codebuddyTranscriptPath,
  createCodebuddyAdapter,
} from '../src/adapters/cli/codebuddy.js';
import { bridgeSpecFor, createCliAdapterSync, resolveCliName } from '../src/adapters/cli/registry.js';
import { drainCodebuddyTranscript } from '../src/services/codebuddy-transcript.js';
import type { PtyHandle } from '../src/adapters/cli/types.js';
import { resolveCliSelection } from '../src/setup/cli-selection.js';
import { stripAnsiScreenText } from '../src/utils/idle-detector.js';
import { decideFirstWriteLiveness } from '../src/utils/input-gate.js';
import { TerminalRenderer } from '../src/utils/terminal-renderer.js';

const SID = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const NATIVE = '1a2b3c4d-0000-4000-8000-000000000011';
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

/** One CodeBuddy 2.188.0 user record, as the CLI appends it on submit. */
function userRecord(text: string, sessionId = SID, timestamp = Date.now()): string {
  return `${JSON.stringify({
    id: '01a22c28-4b66-7eaa-ae4a-61c76bef26ce',
    timestamp,
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text }],
    providerData: { agent: 'cli' },
    sessionId,
  })}\n`;
}

function commandRecord(command: '/clear' | '/new', sessionId: string, args?: string): string {
  return userRecord(
    `<command-name>${command}</command-name>${args ? `<command-args>${args}</command-args>` : ''}`,
    sessionId,
  );
}

function settingsArg(args: string[]): Record<string, unknown> {
  const i = args.indexOf('--settings');
  expect(i).toBeGreaterThanOrEqual(0);
  return JSON.parse(args[i + 1]);
}

describe('CodeBuddy Code adapter: selection', () => {
  it('is reachable by id, program name, short name and its setup number', () => {
    expect(resolveCliName('codebuddy')).toEqual({ kind: 'cli', cliId: 'codebuddy' });
    expect(resolveCliName('cbc')).toEqual({ kind: 'cli', cliId: 'codebuddy' });
    expect(resolveCliSelection('codebuddy').cliId).toBe('codebuddy');
    expect(resolveCliSelection('38').cliId).toBe('codebuddy');
    expect(createCliAdapterSync('codebuddy').id).toBe('codebuddy');
  });
});

describe('CodeBuddy Code adapter: launch argv', () => {
  const adapter = createCodebuddyAdapter('/opt/codebuddy');
  const base = { sessionId: SID, workingDir: '/srv/repo' };

  it('pins a fresh session to the botmux id and trusts the workspace for this process only', () => {
    const args = adapter.buildArgs({ ...base, resume: false });
    expect(args.slice(0, 2)).toEqual(['--session-id', SID]);
    expect(args).not.toContain('--resume');
    expect(args).toContain('--dangerously-skip-permissions');
    expect(settingsArg(args)).toEqual({ trustedDirectories: ['/srv/repo'], promptSuggestionEnabled: false, showTurnDuration: true });
  });

  it('resumes the exact native id, and forks into the botmux id', () => {
    expect(adapter.buildArgs({ ...base, resume: true, resumeSessionId: NATIVE }).slice(0, 2))
      .toEqual(['--resume', NATIVE]);
    const resumed = adapter.buildArgs({ ...base, resume: true });
    expect(resumed.slice(0, 2)).toEqual(['--resume', SID]);
    expect(resumed).not.toContain('--session-id');
    expect(adapter.buildArgs({ ...base, resume: true, resumeSessionId: NATIVE, forkSession: true }).slice(0, 5))
      .toEqual(['--resume', NATIVE, '--fork-session', '--session-id', SID]);
    expect(adapter.buildResumeCommand?.({ sessionId: SID, cliSessionId: NATIVE })).toBe(`codebuddy --resume ${NATIVE}`);
  });

  it('keeps approvals on in hardened mode but still allows `botmux send`', () => {
    const args = adapter.buildArgs({ ...base, resume: false, disableCliBypass: true });
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).toEqual(expect.arrayContaining(['--permission-mode', 'default', '--allowedTools', 'Bash(botmux send:*)']));
  });

  it('passes model and the reasoning levels CodeBuddy has, dropping the rest', () => {
    const args = adapter.buildArgs({ ...base, resume: false, model: ' glm-5.3 ', reasoningEffort: 'xhigh' });
    expect(args).toEqual(expect.arrayContaining(['--model', 'glm-5.3', '--effort', 'xhigh']));
    expect(adapter.buildArgs({ ...base, resume: false, reasoningEffort: 'ultra' })).not.toContain('--effort');
  });

  it('carries the botmux context in the system prompt unless injection is off', () => {
    const args = adapter.buildArgs({ ...base, resume: false, botName: 'probe-bot', larkAppId: 'cli_x' });
    const i = args.indexOf('--append-system-prompt');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toContain('probe-bot');
    expect(adapter.buildArgs({ ...base, resume: false, promptInjection: 'none' })).not.toContain('--append-system-prompt');
  });
});

describe('CodeBuddy Code adapter: transcript location', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'botmux-codebuddy-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('derives the same project directory names CodeBuddy 2.188.0 created', () => {
    // Golden values: directories the real CLI created for these cwds.
    expect(codebuddyProjectKey('/tmp/cbc-work/repo2')).toBe('tmp-cbc-work-repo2');
    expect(codebuddyProjectKey('/tmp/cbc-work/My_Repo.v2')).toBe('tmp-cbc-work-My_Repo.v2');
    expect(codebuddyProjectKey('/tmp/cbc-work/中文 目录')).toBe('tmp-cbc-work-中文 目录');
    expect(codebuddyProjectKey('/tmp/cbc-work/a:b')).toBe('tmp-cbc-work-a-b');
    const long = `/tmp/cbc-work/${'a'.repeat(100)}/${'b'.repeat(100)}/${'c'.repeat(90)}`;
    expect(codebuddyProjectKey(long)).toBe(`tmp-cbc-work-${'a'.repeat(100)}-${'b'.repeat(66)}-usynj6`);
  });

  it('follows symlinks like the CLI does', () => {
    const real = join(root, 'real-repo');
    mkdirSync(real);
    const link = join(root, 'link');
    symlinkSync(real, link);
    expect(codebuddyProjectKey(link)).toBe(codebuddyProjectKey(realpathSync(real)));
    expect(codebuddyProjectKey(link)).not.toBe(codebuddyProjectKey(link.replace('link', 'other')));
  });

  it('tells a missing resume target apart from an unknown location', () => {
    const env = { CODEBUDDY_CONFIG_DIR: join(root, 'cb') };
    const adapter = createCodebuddyAdapter('/opt/codebuddy');
    const cwd = '/srv/repo';
    const probe = (id: string) => adapter.checkResumeTargetExists?.({ sessionId: id, workingDir: cwd, env });
    expect(probe(SID)).toBeUndefined();
    const path = codebuddyTranscriptPath(SID, cwd, env);
    mkdirSync(join(path, '..'), { recursive: true });
    expect(probe(SID)).toBe(false);
    writeFileSync(path, '');
    expect(probe(SID)).toBe(true);
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'other', cliSessionId: SID, workingDir: cwd, env })).toBe(true);
  });
});

describe('CodeBuddy Code adapter: input submission', () => {
  let root: string;
  let env: Record<string, string>;
  const cwd = '/srv/repo';
  beforeEach(() => {
    vi.stubEnv('BOTMUX_TIME_SCALE', '0.02');
    root = mkdtempSync(join(tmpdir(), 'botmux-codebuddy-'));
    env = { CODEBUDDY_CONFIG_DIR: join(root, 'cb') };
    mkdirSync(join(codebuddyTranscriptPath(SID, cwd, env), '..'), { recursive: true });
    writeFileSync(codebuddyTranscriptPath(SID, cwd, env), '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  /** A bare PTY talking to a CodeBuddy composer: a paste frame fills the draft
   *  and CR submits it (appending the user record), except Enters listed in
   *  `dropEnters` which the CLI never sees. */
  function fakeComposer(opts: { dropEnters?: number; neverRecord?: boolean } = {}) {
    const writes: string[] = [];
    let draft = '';
    let enters = 0;
    let activeSessionId = SID;
    const pty: PtyHandle = {
      cliCwd: cwd,
      write(data: string) {
        writes.push(data);
        if (data.startsWith(PASTE_START) && data.endsWith(PASTE_END)) {
          draft = data.slice(PASTE_START.length, -PASTE_END.length);
        } else if (data === '\r') {
          enters++;
          if (enters <= (opts.dropEnters ?? 0) || !draft) return;
          if (!opts.neverRecord) {
            const path = codebuddyTranscriptPath(activeSessionId, cwd, env);
            mkdirSync(join(path, '..'), { recursive: true });
            appendFileSync(path, userRecord(draft, activeSessionId));
          }
          draft = '';
        }
      },
    };
    return {
      pty,
      writes,
      enters: () => enters,
      rotate: (sessionId: string) => { activeSessionId = sessionId; },
    };
  }

  function launchedAdapter() {
    const adapter = createCodebuddyAdapter('/opt/codebuddy');
    adapter.buildArgs({ sessionId: SID, resume: false, workingDir: cwd, env });
    return adapter;
  }

  it('submits multi-line input as one paste and confirms it from the transcript', async () => {
    const composer = fakeComposer();
    const result = await launchedAdapter().writeInput(composer.pty, 'first line\nsecond\x1b[A line');
    expect(result).toMatchObject({ submitted: true, cliSessionId: SID });
    // One frame, newline kept as content, the stray ESC sequence defused.
    expect(composer.writes[0]).toBe(`${PASTE_START}first line\nsecond[A line${PASTE_END}`);
  });

  it('presses Enter again when the first one never reached the composer', async () => {
    const composer = fakeComposer({ dropEnters: 1 });
    const result = await launchedAdapter().writeInput(composer.pty, 'hello');
    expect(result).toMatchObject({ submitted: true, cliSessionId: SID });
    expect(composer.enters()).toBe(2);
  });

  it('reports an unconfirmed submit with a recheck that sees a late record', async () => {
    const composer = fakeComposer({ neverRecord: true });
    const result = await launchedAdapter().writeInput(composer.pty, 'late message');
    expect(result).toMatchObject({ submitted: false });
    const recheck = (result as { recheck?: () => unknown }).recheck!;
    expect(recheck()).toBe(false);
    appendFileSync(codebuddyTranscriptPath(SID, cwd, env), userRecord('late message'));
    expect(recheck()).toMatchObject({ submitted: true, cliSessionId: SID });
  });

  it('looks for the transcript where the CLI child writes, honouring the inherited environment', async () => {
    // Daemon-level CODEBUDDY_CONFIG_DIR with no per-bot override: the child
    // inherits it, so the submit must be confirmed from that directory.
    vi.stubEnv('CODEBUDDY_CONFIG_DIR', env.CODEBUDDY_CONFIG_DIR);
    const inherited = createCodebuddyAdapter('/opt/codebuddy');
    inherited.buildArgs({ sessionId: SID, resume: false, workingDir: cwd, env: {} });
    await expect(inherited.writeInput(fakeComposer().pty, 'inherited')).resolves.toMatchObject({ submitted: true });

    // Removed from the inherited environment: the child no longer writes there.
    const removed = createCodebuddyAdapter('/opt/codebuddy');
    removed.buildArgs({ sessionId: SID, resume: false, workingDir: cwd, env: {}, envUnset: ['CODEBUDDY_CONFIG_DIR'] });
    await expect(removed.writeInput(fakeComposer().pty, 'removed')).resolves.toMatchObject({ submitted: false });
  });

  it('does not report slash commands, which leave no user record, as failed', async () => {
    const composer = fakeComposer({ neverRecord: true });
    await expect(launchedAdapter().writeInput(composer.pty, '/compact')).resolves.toBeUndefined();
  });

  it('uses explicit bracketed paste on persistent backends when sendBracketedPaste is available', async () => {
    const calls: string[] = [];
    const pty: PtyHandle = {
      cliCwd: cwd,
      write: (data: string) => { calls.push(`write:${JSON.stringify(data)}`); },
      sendBracketedPaste: (text: string) => { calls.push(`bracketed:${text}`); },
      pasteText: (text: string) => { calls.push(`paste:${text}`); },
      sendSpecialKeys: (...keys: string[]) => {
        calls.push(`keys:${keys.join(' ')}`);
        appendFileSync(codebuddyTranscriptPath(SID, cwd, env), userRecord('a\nb'));
      },
    };
    const result = await launchedAdapter().writeInput(pty, 'a\nb');
    expect(result).toMatchObject({ submitted: true });
    expect(calls).toEqual(['bracketed:a\nb', 'keys:Enter']);
  });

  it('uses the backend paste on tmux rather than typing escape bytes', async () => {
    const calls: string[] = [];
    const pty: PtyHandle = {
      cliCwd: cwd,
      write: (data: string) => { calls.push(`write:${JSON.stringify(data)}`); },
      pasteText: (text: string) => { calls.push(`paste:${text}`); },
      sendSpecialKeys: (...keys: string[]) => {
        calls.push(`keys:${keys.join(' ')}`);
        appendFileSync(codebuddyTranscriptPath(SID, cwd, env), userRecord('a\nb'));
      },
    };
    const result = await launchedAdapter().writeInput(pty, 'a\nb');
    expect(result).toMatchObject({ submitted: true });
    expect(calls).toEqual(['paste:a\nb', 'keys:Enter']);
  });

  it.each(['/clear', '/new'])('follows the unique post-launch transcript after %s and persists it in write results', async command => {
    const composer = fakeComposer();
    const adapter = launchedAdapter();
    await expect(adapter.writeInput(composer.pty, 'before reset')).resolves.toMatchObject({ submitted: true, cliSessionId: SID });
    composer.rotate(NATIVE);
    const prepared = adapter.prepareRawCommand?.(command)!;
    expect(prepared).toMatch(new RegExp(`^${command} botmux-reset-[0-9a-f-]+$`));
    const token = prepared.split(' ').at(-1)!;
    // Native /clear and /new write command-name + command-args into the next file.
    const nextPath = codebuddyTranscriptPath(NATIVE, cwd, env);
    writeFileSync(nextPath, commandRecord(command, NATIVE, token));
    expect(adapter.resolveActiveSessionId?.(composer.pty)).toBe(NATIVE);
    await expect(adapter.writeInput(composer.pty, 'after reset')).resolves.toMatchObject({ submitted: true, cliSessionId: NATIVE });
    expect(readFileSync(codebuddyTranscriptPath(SID, cwd, env), 'utf8')).not.toContain('after reset');
    expect(readFileSync(nextPath, 'utf8')).toContain('after reset');
    expect(adapter.resolveActiveSessionId?.(composer.pty)).toBe(NATIVE);
  });

  it('matches the native command-args value when the reset already has arguments', () => {
    const composer = fakeComposer();
    const adapter = launchedAdapter();
    const prepared = adapter.prepareRawCommand?.('/clear keep   this')!;
    const token = prepared.split(' ').at(-1)!;
    writeFileSync(codebuddyTranscriptPath(NATIVE, cwd, env), commandRecord('/clear', NATIVE, `keep this ${token}`));
    expect(adapter.resolveActiveSessionId?.(composer.pty)).toBe(NATIVE);
  });

  it('ignores a same-command sibling while the real reset record is lazy', () => {
    const composer = fakeComposer();
    const adapter = launchedAdapter();
    const prepared = adapter.prepareRawCommand?.('/clear')!;
    const token = prepared.split(' ').at(-1)!;
    const siblingPath = codebuddyTranscriptPath('sibling-session', cwd, env);
    writeFileSync(siblingPath, commandRecord('/clear', 'sibling-session', 'botmux-reset-sibling'));
    expect(adapter.resolveActiveSessionId?.(composer.pty)).toBe(SID);

    const nextPath = codebuddyTranscriptPath(NATIVE, cwd, env);
    writeFileSync(nextPath, commandRecord('/clear', NATIVE, token));
    expect(adapter.resolveActiveSessionId?.(composer.pty)).toBe(NATIVE);
    expect(readFileSync(siblingPath, 'utf8')).not.toContain(token);
  });

  it('does not accept a bare same-command record without the unique reset argument', () => {
    const composer = fakeComposer();
    const adapter = launchedAdapter();
    adapter.prepareRawCommand?.('/clear');
    writeFileSync(codebuddyTranscriptPath(NATIVE, cwd, env), commandRecord('/clear', NATIVE));
    expect(adapter.resolveActiveSessionId?.(composer.pty)).toBe(SID);
  });

  it('recovers a direct-terminal reset by unique exact input, without claiming an unrelated new session', async () => {
    const composer = fakeComposer();
    const adapter = launchedAdapter();
    // No prepareRawCommand: a sibling process's new file must not rotate this adapter.
    const siblingPath = codebuddyTranscriptPath('sibling-session', cwd, env);
    writeFileSync(siblingPath, '');
    expect(adapter.resolveActiveSessionId?.(composer.pty)).toBe(SID);

    composer.rotate(NATIVE);
    await expect(adapter.writeInput(composer.pty, 'after local clear')).resolves.toMatchObject({ submitted: true, cliSessionId: NATIVE });
    expect(readFileSync(codebuddyTranscriptPath(SID, cwd, env), 'utf8')).not.toContain('after local clear');
    expect(readFileSync(codebuddyTranscriptPath(NATIVE, cwd, env), 'utf8')).toContain('after local clear');
    expect(readFileSync(siblingPath, 'utf8')).toBe('');
  });

  it('lets recheck discover a late user record in the rotated transcript', async () => {
    const composer = fakeComposer({ neverRecord: true });
    const adapter = launchedAdapter();
    composer.rotate(NATIVE);
    const result = await adapter.writeInput(composer.pty, 'late after clear');
    expect(result).toMatchObject({ submitted: false });
    const nextPath = codebuddyTranscriptPath(NATIVE, cwd, env);
    appendFileSync(nextPath, userRecord('late after clear', NATIVE));
    const recheck = (result as { recheck?: () => unknown }).recheck!;
    expect(recheck()).toMatchObject({ submitted: true, cliSessionId: NATIVE });
    expect(adapter.resolveActiveSessionId?.(composer.pty)).toBe(NATIVE);
  });

  it('fails closed on ambiguous reset candidates and ambiguous late input matches', async () => {
    const composer = fakeComposer({ neverRecord: true });
    const adapter = launchedAdapter();
    composer.rotate(NATIVE);
    adapter.prepareRawCommand?.('/clear');
    writeFileSync(codebuddyTranscriptPath(NATIVE, cwd, env), '');
    writeFileSync(codebuddyTranscriptPath('other-new-session', cwd, env), '');
    expect(adapter.resolveActiveSessionId?.(composer.pty)).toBe(SID);

    const result = await adapter.writeInput(composer.pty, 'ambiguous after clear');
    expect(result).toMatchObject({ submitted: false });
    const recheck = (result as { recheck?: () => unknown }).recheck!;
    appendFileSync(codebuddyTranscriptPath(NATIVE, cwd, env), userRecord('ambiguous after clear', NATIVE));
    appendFileSync(codebuddyTranscriptPath('other-new-session', cwd, env), userRecord('ambiguous after clear', 'other-new-session'));
    expect(recheck()).toBe(false);
    expect(adapter.resolveActiveSessionId?.(composer.pty)).toBe(SID);
  });
});

describe('CodeBuddy Code adapter: screen markers (captured from 2.188.0)', () => {
  const adapter = createCodebuddyAdapter('/opt/codebuddy');
  const rule = '─'.repeat(160);
  // Bytes CodeBuddy wrote when a turn ended: result line, then the composer block.
  const turnEnd = '\x1b[G  └ \x1b[38;2;128;134;139mInterrupted by user\x1b[39m\r\n\r\n'
    + `\x1b[38;2;184;191;197m${rule}\x1b[39m\r\n`
    + '\x1b[38;2;184;191;197m>\x1b[39m \x1b[7m \x1b[27m\x1b[0m\r\n'
    + `\x1b[38;2;184;191;197m${rule}\x1b[39m\r\n`
    + ' · \x1b[1m\x1b[38;2;245;245;245m←\x1b[22m\x1b[38;2;100;104;108m for agents\x1b[39m   '
    + '\x1b[38;2;255;193;7m⏵⏵ bypass permissions on\x1b[39m\r\n';
  const spinnerFrame = '\x1b[2K\x1b[38;2;40;184;148m✸ Waking…\x1b[39m \x1b[38;2;184;191;197m(3s · waiting for model)\x1b[39m';
  const echoedPrompt = '\x1b[38;2;184;191;197m>\x1b[39m run the probe tool\r\n';
  const banner = '╭─── CodeBuddy Code v2.188.0 ───╮\r\n│ Tips for getting started │\r\n╰──────╯\r\n';
  // Shown instead of the composer while CodeBuddy is not signed in.
  const loginMenu = ' Select login method:\r\n ❯ Log in via Chinese Site\r\n   Log in via International Site\r\n'
    + ' (Use ↑↓ to select, Enter to login · Esc to quit)\r\n';

  it('sees the empty composer in the PTY stream, not echoed turns or startup screens', () => {
    expect(adapter.readyPattern!.test(stripAnsiScreenText(turnEnd))).toBe(true);
    for (const chunk of [spinnerFrame, echoedPrompt, banner, loginMenu]) {
      expect(adapter.readyPattern!.test(stripAnsiScreenText(chunk)), JSON.stringify(chunk.slice(0, 40))).toBe(false);
    }
  });

  it('lets the first write through on a rendered composer and holds it on the login menu', async () => {
    // The worker judges the first write on its rendered viewport, where the
    // composer's `─` rules come out blank.
    const firstWrite = async (bytes: string) => {
      const renderer = new TerminalRenderer(160, 45);
      try {
        await renderer.writeAndFlush(bytes);
        return decideFirstWriteLiveness({
          readyPattern: adapter.readyPattern,
          viewport: renderer.rawSnapshot(),
          readySignal: false,
          hardCapReached: false,
        });
      } finally {
        renderer.dispose();
      }
    };
    await expect(firstWrite(banner + turnEnd)).resolves.toMatchObject({ write: true });
    await expect(firstWrite(banner + echoedPrompt)).resolves.toMatchObject({ write: false });
    await expect(firstWrite(banner + loginMenu)).resolves.toMatchObject({ write: false });
  });

  it('recognises the working spinner but not a finished turn', () => {
    for (const busy of [
      '✶ Waking… (1s · waiting for model)',
      '✸ Waking… (4s · streaming · ↑ 17 tokens)',
      '✶ Waking… (12s · running Bash · ⚒ 11 tokens)',
      '✹ Reconnecting… waiting for network… (5s · attempt 3 · esc to stop)',
      ' Messages to be submitted after next tool call (press esc to interrupt and send immediately)',
    ]) expect(adapter.busyPattern!.test(busy), busy).toBe(true);
    for (const idle of ['✔ Worked for 6s', '  └ Interrupted by user', stripAnsiScreenText(turnEnd)]) {
      expect(adapter.busyPattern!.test(idle), idle).toBe(false);
    }
  });
});

describe('CodeBuddy Code transcript bridge', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'botmux-codebuddy-bridge-')); });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  // Record shapes as CodeBuddy 2.188.0 writes them (fields the bridge ignores trimmed).
  const ts = 1796044148000;
  const user = (text: string, t: number) => ({ id: `u${t}`, timestamp: t, type: 'message', role: 'user', content: [{ type: 'input_text', text }], sessionId: SID });
  const assistant = (text: string, t: number, extra: Record<string, unknown> = {}) => ({
    id: `a${t}`, timestamp: t, type: 'message', role: 'assistant', status: 'completed',
    content: [{ providerData: { annotations: [] }, type: 'output_text', text }], sessionId: SID, ...extra,
  });
  const interrupted = (t: number) => ({
    id: `i${t}`, timestamp: t, type: 'message', role: 'assistant', status: 'incomplete',
    content: [{ type: 'output_text', text: 'Interrupted by user' }],
    providerData: { skipRun: true, error: { message: 'Interrupted by user', isNetworkError: false } }, sessionId: SID,
  });
  const failed = (t: number) => ({
    id: `f${t}`, timestamp: t, type: 'message', role: 'assistant', status: 'incomplete',
    content: [{ type: 'output_text', text: 'connect ECONNREFUSED 127.0.0.1:9' }],
    providerData: { error: { message: 'connect ECONNREFUSED 127.0.0.1:9', isNetworkError: true } }, sessionId: SID,
  });
  const lines = (...records: object[]) => records.map(r => `${JSON.stringify(r)}\n`).join('');

  it('turns each user turn into one final answer: the last assistant text before turn-metrics', () => {
    const file = join(root, 't.jsonl');
    writeFileSync(file, lines(
      user('run the probe', ts),
      { type: 'file-history-snapshot', timestamp: ts + 1 },
      { type: 'reasoning', timestamp: ts + 2, content: [] },
      assistant('Let me run it first.', ts + 3),
      { type: 'function_call', name: 'Bash', callId: 'c1', timestamp: ts + 4, arguments: '{"command":"echo ok"}' },
      { type: 'function_call_result', name: 'Bash', callId: 'c1', status: 'completed', timestamp: ts + 5 },
      assistant('The output is `ok`.', ts + 6),
      { type: 'summary', summary: 'run the probe', timestamp: ts + 7 },
      { type: 'turn-metrics', durationMs: 15819, tokenDelta: 52683, timestamp: ts + 8 },
      // Background-task metrics close no user turn.
      { type: 'turn-metrics', durationMs: 10, tokenDelta: 0, source: 'background-task', taskStatus: 'completed', timestamp: ts + 9 },
    ));
    const drained = drainCodebuddyTranscript(file, 0);
    expect(drained.events.map(e => [e.kind, e.text])).toEqual([
      ['user', 'run the probe'],
      ['assistant_final', 'The output is `ok`.'],
    ]);
    expect(drained.events[1].timestampMs).toBe(ts + 8);
    expect(drained.events[0]).toMatchObject({ timestampMs: ts, sourceSessionId: SID });
  });

  it('closes interrupted and failed turns without an answer', () => {
    const file = join(root, 't.jsonl');
    writeFileSync(file, lines(
      user('sleep 60', ts),
      assistant('Running it.', ts + 1),
      interrupted(ts + 2),
      user('try the network', ts + 3),
      failed(ts + 4),
    ));
    const events = drainCodebuddyTranscript(file, 0).events;
    expect(events.map(e => e.kind)).toEqual(['user', 'turn_aborted', 'user', 'assistant_final']);
    expect(events[1].text).toBe('');
    expect(events[3]).toMatchObject({
      text: '', terminalStatus: 'failed', terminalErrorCode: 'codebuddy_turn_failed',
      terminalErrorSummary: 'connect ECONNREFUSED 127.0.0.1:9',
    });
  });

  it('carries the pending answer across drains and waits for a whole trailing line', () => {
    const file = join(root, 't.jsonl');
    writeFileSync(file, lines(user('q', ts), assistant('answer', ts + 1)));
    const first = drainCodebuddyTranscript(file, 0);
    expect(first.events.map(e => e.kind)).toEqual(['user']);
    const metrics = JSON.stringify({ type: 'turn-metrics', durationMs: 5, tokenDelta: 1, timestamp: ts + 2 });
    appendFileSync(file, metrics.slice(0, 10));
    const partial = drainCodebuddyTranscript(file, first.newOffset, first.state);
    expect(partial.events).toEqual([]);
    appendFileSync(file, `${metrics.slice(10)}\n`);
    const done = drainCodebuddyTranscript(file, partial.newOffset, partial.state);
    expect(done.events.map(e => [e.kind, e.text])).toEqual([['assistant_final', 'answer']]);
  });

  it('is what the registry hands the worker, and locates transcripts by id or by live pid', () => {
    expect(bridgeSpecFor('codebuddy')).toBe(createCodebuddyAdapter('/opt/codebuddy').bridgeSpec);
    vi.stubEnv('CODEBUDDY_CONFIG_DIR', join(root, 'cb'));
    const spec = bridgeSpecFor('codebuddy')!;
    const cwd = '/srv/repo';
    const path = codebuddyTranscriptPath(SID, cwd);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '');
    expect(spec.locate.bySessionId(SID, cwd)).toBe(path);
    // cwd unknown or since moved (`/cd`): the id is unique across projects.
    expect(spec.locate.bySessionId(SID)).toBe(path);
    expect(spec.locate.bySessionId(SID, '/srv/elsewhere')).toBe(path);
    expect(spec.locate.bySessionId('../../etc/passwd', cwd)).toBeUndefined();
    // Two projects holding the same id is ambiguous.
    const twin = codebuddyTranscriptPath(SID, '/srv/other');
    mkdirSync(join(twin, '..'), { recursive: true });
    writeFileSync(twin, '');
    expect(spec.locate.bySessionId(SID)).toBeUndefined();

    mkdirSync(join(root, 'cb', 'sessions'), { recursive: true });
    writeFileSync(join(root, 'cb', 'sessions', '4242.json'), JSON.stringify({ pid: 4242, sessionId: SID, cwd, kind: 'interactive' }));
    expect(spec.locate.byPid?.(4242)).toBe(path);
    expect(spec.locate.byPid?.(4243)).toBeUndefined();
  });
});
