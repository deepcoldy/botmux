import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { TmuxPipeBackend } from '../src/adapters/backend/tmux-pipe-backend.js';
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

it.skipIf(!hasTmux)('delivers Doubao text and Ctrl+S as exact raw pane bytes', async () => {
  root = mkdtempSync(join(tmpdir(), 'doubao-submit-'));
  socket = `doubao-submit-${process.pid}-${Date.now()}`; // Test-wide TMUX_TMPDIR fence isolates the server.
  const output = join(root, 'bytes');
  const ready = join(root, 'ready');
  const script = join(root, 'capture.mjs');
  writeFileSync(script, `import { appendFileSync, writeFileSync } from 'node:fs';
process.stdin.setRawMode(true);
writeFileSync(process.argv[3], 'ready');
process.stdin.on('data', data => appendFileSync(process.argv[2], data));
`);
  const { command, prefixArgs } = tsRunnerPrefix();
  const pane = tmux('-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id}',
    '-s', 'fixture', command, ...prefixArgs, script, output, ready).trim();
  const waitFor = async (condition: () => boolean) => {
    const end = Date.now() + 5000;
    while (!condition() && Date.now() < end) await delay(20);
    expect(condition()).toBe(true);
  };
  await waitFor(() => existsSync(ready));
  const backend = new TmuxPipeBackend(pane, { socketName: socket });
  const bytes = () => existsSync(output) ? readFileSync(output) : Buffer.alloc(0);
  const expectSubmission = async (content: string) => {
    const start = bytes().length;
    const expected = Buffer.from(`${content}\x13`);
    expect(backend.submitUnbracketedText(content, 'C-s')).toBe(true);
    await waitFor(() => bytes().length >= start + expected.length);
    await delay(100);
    // In particular, tmux 3.8 must not turn the submit byte into literal ^S.
    expect(bytes().subarray(start)).toEqual(expected);
    expect(tmux('list-buffers')).toBe('');
  };

  await expectSubmission('hiii');
  await expectSubmission('line one  \nsecond line\n中文😀 trailing\\');
  // load-buffer creates no buffer for empty input; the key must still be sent.
  await expectSubmission('');

  tmux('kill-session', '-t', 'fixture');
  expect(backend.submitUnbracketedText('after disconnect', 'C-s')).toBe(false);
  expect(backend.submitUnbracketedText('', 'C-s')).toBe(false);
}, 12_000);
