import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { TmuxPipeBackend } from '../src/adapters/backend/tmux-pipe-backend.js';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { codexNativeComposerState } from '../src/services/codex-terminal-session.js';
import { armPreStartDiagnostic, preStartDiagnosticDetail } from '../src/services/pre-start-diagnostic.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';

const hasTmux = (() => { try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true; } catch { return false; } })();
let root: string | undefined;
let socket: string | undefined;
const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket!, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
afterEach(() => {
  if (socket) { try { tmux('kill-server'); } catch {} }
  if (root) rmSync(root, { recursive: true, force: true });
  socket = root = undefined;
});

it.skipIf(!hasTmux).each(['h', 'l'])('delivers an exact submit frame with native paste mode %s', async mode => {
  root = mkdtempSync(join(tmpdir(), 'codex-frame-'));
  socket = `codex-frame-${process.pid}-${Date.now()}`; // Test-wide TMUX_TMPDIR fence isolates the server.
  const output = join(root, 'bytes');
  const ready = join(root, 'ready');
  const script = join(root, 'capture.mjs');
  writeFileSync(script, `import { appendFileSync, writeFileSync } from 'node:fs';
process.stdin.setRawMode(true);
process.stdout.write('\\x1b[?2004' + process.argv[4]);
writeFileSync(process.argv[3], 'ready');
process.stdin.on('data', data => appendFileSync(process.argv[2], data));
`);
  const { command, prefixArgs } = tsRunnerPrefix();
  const pane = tmux('-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id}', '-s', 'fixture', command, ...prefixArgs, script, output, ready, mode).trim();
  const waitFor = async (condition: () => boolean) => {
    const end = Date.now() + 5000;
    while (!condition() && Date.now() < end) await delay(20);
    expect(condition()).toBe(true);
  };
  await waitFor(() => existsSync(ready));
  const backend = new TmuxPipeBackend(pane, { socketName: socket });
  const content = 'line one  \nsecond\tline\r\n中文😀 ' + 'long'.repeat(2000);
  const expected = Buffer.from(`\x1b[200~${content}\x1b[201~\r`);
  expect(backend.submitBracketedPaste(content)).toBe(true);
  await waitFor(() => existsSync(output) && readFileSync(output).length >= expected.length);
  await delay(100);
  expect(readFileSync(output)).toEqual(expected);
  expect(tmux('list-buffers')).toBe('');
  expect(backend.pasteText('legacy text')).toBe(true);
  const legacy = Buffer.from(mode === 'h' ? '\x1b[200~legacy text\x1b[201~' : 'legacy text');
  await waitFor(() => readFileSync(output).length >= expected.length + legacy.length);
  expect(readFileSync(output)).toEqual(Buffer.concat([expected, legacy]));
  const claude = new TmuxPipeBackend(pane, { socketName: socket, createSession: true, ownsSession: true });
  const claudeStart = readFileSync(output).length;
  const claudeDraft = 'cafe\u0301\n' + content;
  const claudeFrame = Buffer.from(`\x1b[200~${claudeDraft}\x1b[201~`);
  expect(backend.pasteClaudeFramedDraft(content)).toBe(false);
  expect(claude.pasteClaudeFramedDraft(claudeDraft)).toBe(true);
  await waitFor(() => readFileSync(output).length >= claudeStart + claudeFrame.length);
  await delay(100);
  expect(readFileSync(output).subarray(claudeStart)).toEqual(claudeFrame);
  expect(tmux('list-buffers')).toBe('');
  // Empty input must close its paste frame; the next input must remain intact.
  const emptyStart = readFileSync(output).length;
  const emptyFrame = Buffer.from('\x1b[200~\x1b[201~\r');
  const emptySent = backend.submitBracketedPaste('');
  await waitFor(() => readFileSync(output).length > emptyStart);
  await delay(100);
  expect({ sent: emptySent, bytes: readFileSync(output).subarray(emptyStart) })
    .toEqual({ sent: true, bytes: emptyFrame });
  expect(tmux('list-buffers')).toBe('');
  const nextFrame = Buffer.from('\x1b[200~after empty\x1b[201~\r');
  expect(backend.submitBracketedPaste('after empty')).toBe(true);
  await waitFor(() => readFileSync(output).length >= emptyStart + emptyFrame.length + nextFrame.length);
  await delay(100);
  expect(readFileSync(output).subarray(emptyStart)).toEqual(Buffer.concat([emptyFrame, nextFrame]));
  tmux('kill-session', '-t', 'fixture');
  expect(backend.submitBracketedPaste('after disconnect')).toBe(false);
  expect(backend.submitBracketedPaste('')).toBe(false);
});

it.skipIf(!hasTmux)('observes a real Codex-shaped error frame after an acknowledged paste with no history receipt', async () => {
  root = mkdtempSync(join(tmpdir(), 'codex-no-receipt-'));
  socket = `codex-no-receipt-${process.pid}-${Date.now()}`;
  const script = join(root, 'fixture.mjs');
  const variable = process.env.CODEX_HOME;
  process.env.CODEX_HOME = root;
  try {
    writeFileSync(script, String.raw`
process.stdin.setRawMode(true);
function paint(error) {
  process.stdout.write('\x1b[2J\x1b[H' + (error ? '■ unexpected status 401: synthetic-private-provider-body\r\n' : '')
    + '\x1b[4;1H› Ask Codex to do anything\r\nContext 100% left\x1b[4;3H');
}
paint(false);
let input = '';
process.stdin.on('data', data => { input += data; if (input.includes('\x1b[201~\r')) paint(true); });
`);
    const { command, prefixArgs } = tsRunnerPrefix();
    const pane = tmux('-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id}', '-s', 'fixture', command, ...prefixArgs, script).trim();
    const backend = new TmuxPipeBackend(pane, { socketName: socket, ownsSession: true });
    const frame = () => backend.capturePreStartDiagnosticFrame();
    const deadline = Date.now() + 3000;
    while (codexNativeComposerState(frame()) !== 'empty' && Date.now() < deadline) await delay(20);
    expect(codexNativeComposerState(frame())).toBe('empty');
    expect(await backend.captureRecentText(2)).not.toContain('synthetic-private-provider-body');

    let classify: ReturnType<typeof armPreStartDiagnostic> | undefined;
    const before = frame()!;
    const result = await createCodexAdapter().writeInput(backend, 'exact fixture prompt', {
      onPasteAcknowledged: () => { classify = armPreStartDiagnostic(before, 'exact fixture prompt'); },
    });
    expect(result?.submitted).toBe(false);
    expect(await result?.recheck?.()).toBe(false);
    const after = frame()!;
    expect(codexNativeComposerState(after)).toBe('empty');
    expect(after.viewport).toContain('■ unexpected status 401: synthetic-private-provider-body');
    expect(classify).toBeDefined();
    expect(preStartDiagnosticDetail(classify?.(after))).toBe('Provider API authentication failed (HTTP 401)');
    expect(await backend.captureRecentText(24)).toContain('■ unexpected status 401: synthetic-private-provider-body');
    expect(armPreStartDiagnostic(after, 'normal prompt')(after)).toBeUndefined();
    expect(armPreStartDiagnostic(before, 'echo might wrap: unexpected status 401: input text')(after)).toBeUndefined();
    tmux('resize-window', '-t', 'fixture', '-x', '90');
    expect(armPreStartDiagnostic(before, 'normal prompt')(frame()!)).toBeUndefined();
  } finally {
    if (variable === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = variable;
  }
}, 12_000);
