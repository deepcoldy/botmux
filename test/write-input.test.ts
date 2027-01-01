/**
 * Unit tests for CLI adapter writeInput() — verifies correct PtyHandle
 * method calls for each adapter in tmux vs non-tmux mode.
 *
 * Actual behavior (not the intended/ideal design):
 * - Claude Code (tmux): uses explicit bracketed paste (`sendBracketedPaste`) +
 *   Enter when the backend exposes it (TmuxPipeBackend via ESC[200~ +
 *   load-buffer/paste-buffer -r + ESC[201~, and HERDR); falls back to chunked
 *   `sendText` per line + `\` + Enter on keyed mocks omitting `sendBracketedPaste`.
 * - Claude Code (raw PTY): keeps the explicit \x1b[200~...\x1b[201~ wrapping
 *   since we control the markers directly there.
 * - CoCo (tmux): single pasteText with whole content + delayed Enter — tmux
 *   `load-buffer` + `paste-buffer -d` wraps in bracketed paste markers when
 *   the pane has them on (Ink default). PR #4 / 59afae5 (May 2026) moved
 *   off the per-line typing model that claude-code uses: Trae CLI 0.120.31
 *   fresh-spawn treated the rapid send-keys -l burst as an open-ended paste
 *   and swallowed the trailing Enter as a soft-newline, stranding the
 *   message in the input box. Submit is verified via CoCo's platform-specific
 *   history.jsonl.
 * - CoCo (raw PTY): same explicit \x1b[200~...\x1b[201~ wrap as claude-code.
 * - Other adapters (Aiden/Genius/MTR): use plain sendText + Enter
 *   in tmux, or write(content) + \r in raw mode. The whole content (including
 *   newlines) is sent in one sendText call — those CLIs tolerate raw LF.
 * - Hermes: single pasteText with the whole content + delayed Enter. Its
 *   prompt_toolkit composer handles a bracketed paste in one event, while the
 *   old sendText burst's trailing Enter is swallowed by the 50ms anti-paste
 *   guard on a cold start (opening prompt stranded until manual Enter).
 * - OpenCode: short single-line prompts use sendText + Enter; multiline or
 *   large prompts use pasteText + Enter so OpenTUI receives bracketed paste.
 *
 * Run:  pnpm vitest run test/write-input.test.ts
 */
// Must stay the first import: this file fakes node:fs, so refuse to run outside
// the data-dir fence instead of touching live botmux data (see the helper).
import './helpers/require-fenced-data-dir.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { flushFakeTimers } from './helpers/flush-fake-timers.js';

vi.mock('node:child_process', () => {
  const actual = require('node:child_process') as typeof import('node:child_process');
  return {
    ...actual,
    execSync: vi.fn(() => ''),
    // Bounded pid → open-file probes (utils/process-open-files) run lsof via
    // execFileSync; mirror execSync's "ran fine, nothing open" stub.
    execFileSync: vi.fn(() => ''),
    // writeInput's coco/codex paths call execFile. Spreading the real builtin
    // without stubbing it would spawn live CLIs and hang the file (measured).
    execFile: vi.fn((...args: unknown[]) => {
      const cb = args.find(a => typeof a === 'function') as ((...a: unknown[]) => void) | undefined;
      if (cb) queueMicrotask(() => cb(null, '', ''));
      return {};
    }),
    spawn: vi.fn(),
    spawnSync: vi.fn(() => ({ status: 0, stdout: '', stderr: '' })),
  };
});

// A synchronous `require`, NOT `await import()`. An `await import()` inside a mock
// factory HANGS under `bun test`: the file emits no output at all and is eventually
// killed, which looks like "0 tests collected" rather than an error — the most
// dangerous shape of failure, since it reads as success. `require` resolves at the
// same moment for both runners and does not deadlock.
vi.mock('node:fs', () => {
  const memfs = require('memfs') as typeof import('memfs');
  return memfs.fs;
});

import {
  CLAUDE_INPUT_CHUNK_BYTES,
  CLAUDE_MIN_FALLBACK_FINGERPRINT_LEN,
  chunkTextByUtf8Bytes,
  createClaudeCodeAdapter,
  extractMessageContentForFingerprint,
  makeSubmitFingerprint,
  sanitizeClaudeInput,
} from '../src/adapters/cli/claude-code.js';
import { createAidenAdapter } from '../src/adapters/cli/aiden.js';
import { createCocoAdapter } from '../src/adapters/cli/coco.js';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { createCursorAdapter } from '../src/adapters/cli/cursor.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { createGeniusAdapter } from '../src/adapters/cli/genius.js';
import { createOpenCodeAdapter } from '../src/adapters/cli/opencode.js';
import { createMtrAdapter } from '../src/adapters/cli/mtr.js';
import { createHermesAdapter } from '../src/adapters/cli/hermes.js';
import { createDshAdapter } from '../src/adapters/cli/dsh.js';
import { createPiAdapter } from '../src/adapters/cli/pi.js';
import { createKimiAdapter } from '../src/adapters/cli/kimi.js';
import { createGrokAdapter } from '../src/adapters/cli/grok.js';
import { createRelayAdapter } from '../src/adapters/cli/relay.js';
import { createSeedAdapter } from '../src/adapters/cli/seed.js';
import { createKiroCliAdapter } from '../src/adapters/cli/kiro-cli.js';
import type { CliAdapter, PtyHandle } from '../src/adapters/cli/types.js';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { codexHistoryPath } from '../src/services/codex-paths.js';
import { codexTerminalSessionIsBound } from '../src/services/codex-terminal-session.js';
import * as codexTranscript from '../src/services/codex-transcript.js';

// ── Speed: collapse the adapters' real-time submit waits ───────────────────
// writeInput()'s submit-confirmation polls the (memfs-mocked, synchronous)
// history/transcript with real wall-clock budgets — ~0.5–3s per case across
// 90+ tests, which made this the single slowest file in the whole suite.
// BOTMUX_TIME_SCALE (read lazily by src/utils/timing.ts) shrinks every
// delay/poll budget by this factor WITHOUT changing which branch the code
// takes: memfs writes are synchronous, so the submit marker is already present
// the instant the poll starts. The few tests that choreograph their OWN
// real-time events (a transcript append fired on a timer) scale those delays by
// TIME_SCALE as well, so the relative ordering against the (now shrunken) poll
// budget is preserved.
// Default to 0.1, but honor an externally-set BOTMUX_TIME_SCALE so the
// benchmark (scripts/bench-tests.ts) can measure the un-scaled "before" timing
// by exporting BOTMUX_TIME_SCALE=1. TIME_SCALE always reflects the *effective*
// scale, so the choreographed delay below stays consistent with the adapter's
// (equally scaled) confirm budget.
process.env.BOTMUX_TIME_SCALE ??= '0.05';
const TIME_SCALE = Number(process.env.BOTMUX_TIME_SCALE);

afterEach(() => {
  // Bun's `runAllTimersAsync` can leave fake timers installed when a test
  // times out before `finally`. A leftover fake clock then hangs every later
  // `writeInput` poll in this file (measured: a cascade of 30s timeouts).
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const COCO_HISTORY_PATH = platform() === 'darwin'
  ? join(homedir(), 'Library', 'Caches', 'coco', 'history.jsonl')
  : join(homedir(), '.cache', 'coco', 'history.jsonl');
// traecli 0.201.5+ submit log (Codex-shaped {session_id, ts, text}), shared
// with the traex adapter. coco's writeInput polls this IN ADDITION to the
// legacy ~/.cache/coco/history.jsonl ({content, mode:"user"}) path.
const TRAE_HISTORY_PATH = join(homedir(), '.trae', 'cli', 'history.jsonl');
const CLAUDE_KEYBINDINGS_PATH = join(homedir(), '.claude', 'keybindings.json');

function appendCodexHistory(content: string, sessionId?: string): void {
  const path = codexHistoryPath();
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify({ session_id: sessionId, text: content }) + '\n');
}

function resetCodexHistory(): void {
  const path = codexHistoryPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
}

function appendCocoHistory(content: string): void {
  mkdirSync(dirname(COCO_HISTORY_PATH), { recursive: true });
  appendFileSync(COCO_HISTORY_PATH, JSON.stringify({ content, mode: 'user', timestamp: new Date().toISOString() }) + '\n');
}

function resetCocoHistory(): void {
  mkdirSync(dirname(COCO_HISTORY_PATH), { recursive: true });
  writeFileSync(COCO_HISTORY_PATH, '');
}

function appendTraeHistory(content: string, sessionId = 'coco-test-session'): void {
  mkdirSync(dirname(TRAE_HISTORY_PATH), { recursive: true });
  appendFileSync(TRAE_HISTORY_PATH, JSON.stringify({ session_id: sessionId, ts: Date.now(), text: content }) + '\n');
}

function resetTraeHistory(): void {
  mkdirSync(dirname(TRAE_HISTORY_PATH), { recursive: true });
  writeFileSync(TRAE_HISTORY_PATH, '');
}

function writeClaudeKeybindings(bindings: Record<string, string>): void {
  mkdirSync(dirname(CLAUDE_KEYBINDINGS_PATH), { recursive: true });
  writeFileSync(CLAUDE_KEYBINDINGS_PATH, JSON.stringify({
    bindings: [{ context: 'Chat', bindings }],
  }));
}

function removeClaudeKeybindings(): void {
  try { rmSync(CLAUDE_KEYBINDINGS_PATH); } catch { /* absent */ }
}

function makeTmuxPty(opts?: { confirmCodexSubmit?: boolean; codexSessionId?: string }) {
  const confirmCodexSubmit = opts?.confirmCodexSubmit ?? true;
  let submittedText = '';
  return {
    write: vi.fn(),
    sendText: vi.fn((text: string) => { submittedText = text; }),
    sendSpecialKeys: vi.fn((key: string) => {
      if (confirmCodexSubmit && key === 'Enter') appendCodexHistory(submittedText, opts?.codexSessionId);
    }),
    pasteText: vi.fn((text: string) => { submittedText = text; }),
    sendBracketedPaste: vi.fn((text: string) => { submittedText = text; }),
    submitBracketedPaste: vi.fn((text: string) => {
      if (confirmCodexSubmit) appendCodexHistory(text, opts?.codexSessionId);
    }),
  } satisfies PtyHandle;
}

/** Tmux-shaped mock without `sendBracketedPaste`, exercising keyed `sendText` fallbacks. */
function makeKeyedTmuxPty() {
  return {
    write: vi.fn(),
    sendText: vi.fn(),
    sendSpecialKeys: vi.fn(),
    pasteText: vi.fn(),
  } satisfies PtyHandle;
}

function makeRawPty(opts?: { confirmCodexSubmit?: boolean; codexSessionId?: string }) {
  const confirmCodexSubmit = opts?.confirmCodexSubmit ?? true;
  let submittedText = '';
  return {
    write: vi.fn((data: string) => {
      if (data === '\r') {
        if (confirmCodexSubmit) appendCodexHistory(submittedText, opts?.codexSessionId);
        return;
      }
      if (data.endsWith('\r')) {
        submittedText += data.slice(0, -1);
        if (confirmCodexSubmit) appendCodexHistory(submittedText, opts?.codexSessionId);
        return;
      }
      submittedText += data;
    }),
  } satisfies PtyHandle;
}

type AdapterEntry = [string, CliAdapter];

/** Adapters that use plain sendText+Enter (tmux) / write+CR (raw) — Aiden,
 *  Genius, MTR. (Codex uses a single submit frame; its
 *  TUI treats every literal \n as Enter, so a multi-line burst fragmented into
 *  per-line submits / "Queued follow-up inputs" — bracketed paste fixes it.
 *  Hermes moved to PASTE_BUFFER_ADAPTERS too: on a cold start its prompt_toolkit
 *  composer drains the send-keys burst together with the trailing Enter, and
 *  Hermes' 50ms anti-paste window (#10994) then drops that Enter as a pasted
 *  newline, stranding the opening prompt until a manual Enter.) */
const PLAIN_ADAPTERS: AdapterEntry[] = [
  ['aiden', createAidenAdapter('/bin/aiden')],
  ['genius', createGeniusAdapter('/bin/genius')],
  ['mtr', createMtrAdapter('/bin/mtr')],
];

const OPENCODE_ADAPTER: AdapterEntry = ['opencode', createOpenCodeAdapter('/bin/opencode')];
/** Node runner adapters use a one-line base64 control protocol so multiline
 *  content cannot be split by terminal Enter semantics. */
const APP_RUNNER_ADAPTERS: AdapterEntry[] = [
  ['dsh', createDshAdapter('/bin/dsh')],
];

/** Claude Code: explicit bracketed paste when supported, else keyed soft-newline typing. */
const CLAUDE_CODE_ADAPTER: AdapterEntry = ['claude-code', createClaudeCodeAdapter('/bin/claude')];

/** Adapters that use tmux pasteText (load-buffer + paste-buffer -d) with
 *  delayed Enter — CoCo / Trae CLI, Kimi, Pi, and Hermes. See coco.ts for the
 *  Trae 0.120.31 burst bug, and codex.ts for the per-line-submit bug bracketed paste fixes
 *  (Codex 0.134+ handles bracketed paste correctly — the old "Codex exits on
 *  bracketed paste" note was true only for a much earlier build).
 *  Hermes: its prompt_toolkit composer's 50ms anti-paste guard (issue #10994)
 *  eats the trailing Enter of the old send-keys burst on cold start, so the
 *  opening prompt strands until a manual Enter; a single bracketed-paste
 *  event keeps embedded newlines inert and submits reliably. */
const PASTE_BUFFER_ADAPTERS: AdapterEntry[] = [
  ['coco', createCocoAdapter('/bin/coco')],
  ['kimi', createKimiAdapter('/bin/kimi')],
  ['pi', createPiAdapter('/bin/pi')],
  ['hermes', createHermesAdapter('/bin/hermes')],
];

/** Adapters that wrap content in bracketed-paste markers (\x1b[200~ ... \x1b[201~)
 *  in non-tmux mode. */
const CODEX_SUBMIT_ADAPTER: AdapterEntry = ['codex', createCodexAdapter('/bin/codex')];
const BRACKETED_PASTE_FALLBACK_ADAPTERS: AdapterEntry[] = [
  CODEX_SUBMIT_ADAPTER,
  CLAUDE_CODE_ADAPTER,
  ...PASTE_BUFFER_ADAPTERS,
];

const ALL_ADAPTERS: AdapterEntry[] = [
  CODEX_SUBMIT_ADAPTER,
  CLAUDE_CODE_ADAPTER,
  ...PASTE_BUFFER_ADAPTERS,
  ...PLAIN_ADAPTERS,
  OPENCODE_ADAPTER,
  ...APP_RUNNER_ADAPTERS,
];

function decodeRunnerLine(line: string, prefix: string): any {
  expect(line.startsWith(prefix)).toBe(true);
  const encoded = line.slice(prefix.length).replace(/\r$/, '');
  return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
}

// =========================================================================
// 1. Single-line content
// =========================================================================

describe('Pi paste submission', () => {
  it.each(['tmux', 'raw'] as const)('%s preserves trailing backslashes and submits exactly once', async (mode) => {
    for (const content of ['path\\', '\\', 'path\\\\', '第一行\n\npath\\', 'x'.repeat(2_000) + '\\', 'plain\ntext', 'path\\\n']) {
      let composer = '';
      const submitted: string[] = [];
      // Model Pi's editor boundary, not the adapter's write sequence: Enter
      // after a backslash inserts a newline; otherwise submit trims the value.
      const enter = () => {
        if (composer.endsWith('\\')) composer = composer.slice(0, -1) + '\n';
        else {
          submitted.push(composer.trim());
          composer = '';
        }
      };
      const write = (text: string) => {
        if (text === '\r') enter();
        else {
          expect(text.startsWith('\x1b[200~')).toBe(true);
          expect(text.endsWith('\x1b[201~')).toBe(true);
          composer += text.slice(6, -6);
        }
      };
      const pty: PtyHandle = mode === 'raw' ? { write } : {
        write,
        pasteText: text => { composer += text; },
        sendSpecialKeys: key => {
          expect(key).toBe('Enter');
          enter();
        },
      };
      await createPiAdapter('/bin/pi').writeInput(pty, content);
      expect(submitted).toEqual([content.trim()]);
      expect(composer).toBe('');
    }
  });

  it.each(['tmux', 'raw'] as const)('%s pastes content without a trailing backslash byte for byte', async (mode) => {
    vi.useFakeTimers();
    try {
      for (const content of ['plain', 'a\\b', 'path\\\n', '第一行\n\n第二行 ', '\\ leading']) {
        const pasted: string[] = [];
        const pty: PtyHandle = mode === 'raw'
          ? { write: text => { if (text !== '\r') pasted.push(text); } }
          : { write: () => {}, pasteText: text => { pasted.push(text); }, sendSpecialKeys: () => true };
        const write = createPiAdapter('/bin/pi').writeInput(pty, content);
        await flushFakeTimers(2_000);
        await write;
        expect(pasted).toEqual([mode === 'raw' ? `\x1b[200~${content}\x1b[201~` : content]);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('writeInput: single-line, tmux mode', () => {
  it('claude-code: sendBracketedPaste + Enter, no sendText or pasteText', async () => {
    const pty = makeTmuxPty();
    await CLAUDE_CODE_ADAPTER[1].writeInput(pty, 'hello world');
    expect(pty.sendBracketedPaste).toHaveBeenCalledExactlyOnceWith('hello world');
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
    expect(pty.sendText).not.toHaveBeenCalled();
    expect(pty.pasteText).not.toHaveBeenCalled();
  });

  it('claude-code (keyed fallback): sendText + Enter when sendBracketedPaste is absent', async () => {
    const pty = makeKeyedTmuxPty();
    await CLAUDE_CODE_ADAPTER[1].writeInput(pty, 'hello world');
    expect(pty.sendText).toHaveBeenCalledWith('hello world');
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
    expect(pty.pasteText).not.toHaveBeenCalled();
  });

  it.each([...PLAIN_ADAPTERS, OPENCODE_ADAPTER])('%s: sendText + Enter, no pasteText', async (_name, adapter) => {
    const pty = makeTmuxPty();
    await adapter.writeInput(pty, 'hello world');
    expect(pty.sendText).toHaveBeenCalledWith('hello world');
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
    expect(pty.pasteText).not.toHaveBeenCalled();
  });

  it.each([
    ['hermes', createHermesAdapter('/bin/hermes')],
    ['pi', createPiAdapter('/bin/pi')],
    ['mtr', createMtrAdapter('/bin/mtr')],
  ] satisfies AdapterEntry[])('%s: returns undefined without authoritative submit evidence', async (_name, adapter) => {
    const result = await adapter.writeInput(makeTmuxPty(), 'silent submit path');
    expect(result).toBeUndefined();
  });

  it.each(PASTE_BUFFER_ADAPTERS)('%s: pasteText + delayed Enter, no sendText', async (_name, adapter) => {
    const pty = makeTmuxPty();
    await adapter.writeInput(pty, 'hello world');
    expect(pty.pasteText).toHaveBeenCalledWith('hello world');
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
    expect(pty.sendText).not.toHaveBeenCalled();
  });

  it.each(APP_RUNNER_ADAPTERS)('%s: sends a base64 runner control line + Enter', async (_name, adapter) => {
    const pty = makeTmuxPty();
    await adapter.writeInput(pty, 'hello world');
    const line = pty.sendText.mock.calls[0]?.[0] ?? '';
    expect(decodeRunnerLine(line, '::botmux-dsh:')).toEqual({ type: 'message', content: 'hello world' });
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
    expect(pty.pasteText).not.toHaveBeenCalled();
  });
});

describe('writeInput: single-line, non-tmux mode', () => {
  it.each([...PLAIN_ADAPTERS, OPENCODE_ADAPTER])('%s: write(content) + CR', async (_name, adapter) => {
    const pty = makeRawPty();
    await adapter.writeInput(pty, 'hello world');
    const allWritten = pty.write.mock.calls.map(c => c[0]).join('');
    expect(allWritten).toBe('hello world\r');
  });

  it.each(BRACKETED_PASTE_FALLBACK_ADAPTERS)('%s: wraps in bracketed paste + CR', async (_name, adapter) => {
    const pty = makeRawPty();
    await adapter.writeInput(pty, 'hello world');
    const allWritten = pty.write.mock.calls.map(c => c[0]).join('');
    expect(allWritten).toContain('\x1b[200~');
    expect(allWritten).toContain('hello world');
    expect(allWritten).toContain('\x1b[201~');
    expect(allWritten.endsWith('\r')).toBe(true);
  });

  it.each(APP_RUNNER_ADAPTERS)('%s: writes a base64 runner control line + CR', async (_name, adapter) => {
    const pty = makeRawPty();
    await adapter.writeInput(pty, 'hello world');
    const allWritten = pty.write.mock.calls.map(c => c[0]).join('');
    expect(decodeRunnerLine(allWritten, '::botmux-dsh:')).toEqual({ type: 'message', content: 'hello world' });
    expect(allWritten.endsWith('\r')).toBe(true);
  });
});

// =========================================================================
// 2. Multiline content
//    - CLAUDE_CODE / CoCo / Codex / Kimi / Pi / Hermes: bracketed paste
//      (pasteText) with the whole string — the embedded \n stay content, only
//      the trailing Enter submits.
//    - PLAIN adapters (Aiden/Genius/MTR): sendText with the
//      whole string (including \n) — those CLIs treat literal LF as a newline,
//      not a submit, so only the trailing Enter submits.
//    - OpenCode: pasteText for multiline/large prompts so its TUI receives
//      bracketed paste rather than slow literal key replay.
// =========================================================================

const MULTILINE = 'first line\n\nSession ID: abc-123';

describe('writeInput: multiline, tmux mode', () => {
  it.each(PLAIN_ADAPTERS)('%s: sendText(whole) + Enter, no pasteText', async (_name, adapter) => {
    const pty = makeTmuxPty();
    await adapter.writeInput(pty, MULTILINE);
    expect(pty.sendText).toHaveBeenCalledWith(MULTILINE);
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
    expect(pty.pasteText).not.toHaveBeenCalled();
  });

  it('opencode: short single-line input uses sendText + Enter', async () => {
    const [, adapter] = OPENCODE_ADAPTER;
    const pty = makeTmuxPty();
    await adapter.writeInput(pty, 'hello world');
    expect(pty.sendText).toHaveBeenCalledWith('hello world');
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
    expect(pty.pasteText).not.toHaveBeenCalled();
  });

  it('opencode: long single-line input uses pasteText + Enter', async () => {
    const [, adapter] = OPENCODE_ADAPTER;
    const input = 'x'.repeat(151);
    const pty = makeTmuxPty();
    await adapter.writeInput(pty, input);
    expect(pty.pasteText).toHaveBeenCalledWith(input);
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
    expect(pty.sendText).not.toHaveBeenCalled();
  });

  it('opencode: multiline input uses pasteText + Enter', async () => {
    const [, adapter] = OPENCODE_ADAPTER;
    const pty = makeTmuxPty();
    await adapter.writeInput(pty, MULTILINE);
    expect(pty.pasteText).toHaveBeenCalledWith(MULTILINE);
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
    expect(pty.sendText).not.toHaveBeenCalled();
  });

  it('opencode: slash commands keep sendText even when long or multiline', async () => {
    const [, adapter] = OPENCODE_ADAPTER;
    const input = `/help\n${'x'.repeat(151)}`;
    const pty = makeTmuxPty();
    await adapter.writeInput(pty, input);
    expect(pty.sendText).toHaveBeenCalledWith(input);
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
    expect(pty.pasteText).not.toHaveBeenCalled();
  });

  it.each(APP_RUNNER_ADAPTERS)('%s: preserves multiline content inside the control payload', async (_name, adapter) => {
    const pty = makeTmuxPty();
    await adapter.writeInput(pty, MULTILINE);
    const line = pty.sendText.mock.calls[0]?.[0] ?? '';
    expect(decodeRunnerLine(line, '::botmux-dsh:')).toEqual({ type: 'message', content: MULTILINE });
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
    expect(pty.pasteText).not.toHaveBeenCalled();
  });

  it('claude-code: sendBracketedPaste(whole) + Enter in tmux mode, no sendText or pasteText', async () => {
    const pty = makeTmuxPty();
    await CLAUDE_CODE_ADAPTER[1].writeInput(pty, MULTILINE);
    expect(pty.sendBracketedPaste).toHaveBeenCalledExactlyOnceWith(MULTILINE);
    expect(pty.sendSpecialKeys).toHaveBeenLastCalledWith('Enter');
    expect(pty.sendText).not.toHaveBeenCalled();
    expect(pty.pasteText).not.toHaveBeenCalled();
  });

  it('claude-code (keyed fallback): sendText per-line + `\\` + Enter when sendBracketedPaste is absent', async () => {
    // 'first line\n\nSession ID: abc-123' splits into 3 lines: non-empty, empty, non-empty.
    // Expected calls (in order):
    //   sendText('first line'), sendText('\\'), sendSpecialKeys('Enter')   ← soft-newline 1
    //   sendText('\\'), sendSpecialKeys('Enter')                            ← soft-newline 2 (skip empty content)
    //   sendText('Session ID: abc-123'), sendSpecialKeys('Enter')           ← submit
    const pty = makeKeyedTmuxPty();
    await CLAUDE_CODE_ADAPTER[1].writeInput(pty, MULTILINE);
    expect(pty.pasteText).not.toHaveBeenCalled();
    expect(pty.sendText).toHaveBeenCalledWith('first line');
    expect(pty.sendText).toHaveBeenCalledWith('Session ID: abc-123');
    const backslashCalls = pty.sendText.mock.calls.filter(c => c[0] === '\\').length;
    expect(backslashCalls).toBe(2);
    expect(pty.sendSpecialKeys).toHaveBeenLastCalledWith('Enter');
  });

  it('claude-code: respects custom chat keybindings where Enter is newline and Meta+Enter submits', async () => {
    const adapter = createClaudeCodeAdapter('/bin/claude');
    writeClaudeKeybindings({
      'cmd+enter': 'chat:submit',
      'meta+enter': 'chat:submit',
      enter: 'chat:newline',
    });
    try {
      const pty = makeTmuxPty();
      await adapter.writeInput(pty, MULTILINE);
      expect(pty.sendBracketedPaste).toHaveBeenCalledExactlyOnceWith(MULTILINE);
      expect(pty.sendSpecialKeys.mock.calls).toEqual([['M-Enter']]);

      const keyedPty = makeKeyedTmuxPty();
      await adapter.writeInput(keyedPty, MULTILINE);

      expect(keyedPty.pasteText).not.toHaveBeenCalled();
      expect(keyedPty.sendText).toHaveBeenCalledWith('first line');
      expect(keyedPty.sendText).toHaveBeenCalledWith('Session ID: abc-123');
      expect(keyedPty.sendText).not.toHaveBeenCalledWith('\\');
      expect(keyedPty.sendSpecialKeys.mock.calls).toEqual([
        ['Enter'],
        ['Enter'],
        ['M-Enter'],
      ]);
    } finally {
      removeClaudeKeybindings();
    }
  });

  it('kiro-cli: sends multiline input with documented Ctrl+J soft newlines', async () => {
    const adapter = createKiroCliAdapter('/bin/kiro-cli');
    const pty = makeTmuxPty();
    await adapter.writeInput(pty, MULTILINE);

    expect(pty.pasteText).not.toHaveBeenCalled();
    expect(pty.sendText.mock.calls.map(c => c[0])).toEqual(['/session-id', 'first line', 'Session ID: abc-123']);
    expect(pty.sendSpecialKeys.mock.calls).toEqual([
      ['Enter'],
      ['C-j'],
      ['C-j'],
      ['Enter'],
    ]);
  });

  it('kiro-cli: asks for /session-id only once per PTY', async () => {
    const adapter = createKiroCliAdapter('/bin/kiro-cli');
    const pty = makeTmuxPty();

    await adapter.writeInput(pty, 'first');
    await adapter.writeInput(pty, 'second');

    expect(pty.sendText.mock.calls.map(c => c[0])).toEqual(['/session-id', 'first', 'second']);
    expect(pty.sendSpecialKeys.mock.calls).toEqual([
      ['Enter'],
      ['Enter'],
      ['Enter'],
    ]);
  });

  it('kiro-cli: asks for /session-id once in raw PTY fallback', async () => {
    const adapter = createKiroCliAdapter('/bin/kiro-cli');
    const pty = makeRawPty();

    await adapter.writeInput(pty, 'first');
    await adapter.writeInput(pty, 'second');

    expect(pty.write.mock.calls.map(c => c[0])).toEqual([
      '/session-id\r',
      'first',
      '\r',
      'second',
      '\r',
    ]);
  });

  it('claude-code: fails before typing when only unsupported Cmd+Enter can submit', async () => {
    const adapter = createClaudeCodeAdapter('/bin/claude');
    writeClaudeKeybindings({
      'cmd+enter': 'chat:submit',
      enter: 'chat:newline',
    });
    try {
      const pty = makeTmuxPty();
      const result = await adapter.writeInput(pty, MULTILINE);

      expect(pty.sendBracketedPaste).not.toHaveBeenCalled();
      expect(pty.pasteText).not.toHaveBeenCalled();
      expect(pty.sendText).not.toHaveBeenCalled();
      expect(pty.sendSpecialKeys).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        submitted: false,
        failureReason: expect.stringContaining('terminal-sendable'),
      });
    } finally {
      removeClaudeKeybindings();
    }
  });

  it('claude-code: fails before typing when only unsendable Ctrl+Enter can submit', async () => {
    // Terminals cannot distinguish Ctrl+Enter from Enter, so it must NOT be
    // treated as a sendable submit key — fail fast instead of phantom-submitting.
    const adapter = createClaudeCodeAdapter('/bin/claude');
    writeClaudeKeybindings({
      'ctrl+enter': 'chat:submit',
      enter: 'chat:newline',
    });
    try {
      const pty = makeTmuxPty();
      const result = await adapter.writeInput(pty, MULTILINE);

      expect(pty.sendText).not.toHaveBeenCalled();
      expect(pty.sendSpecialKeys).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        submitted: false,
        failureReason: expect.stringContaining('terminal-sendable'),
      });
    } finally {
      removeClaudeKeybindings();
    }
  });

  it('claude-code: fails before typing when Enter is newline and no submit key is bound', async () => {
    // A config that remaps Enter to newline without binding any chat:submit key
    // would otherwise type the message and emit newlines forever — fail fast.
    const adapter = createClaudeCodeAdapter('/bin/claude');
    writeClaudeKeybindings({ enter: 'chat:newline' });
    try {
      const pty = makeTmuxPty();
      const result = await adapter.writeInput(pty, MULTILINE);

      expect(pty.sendText).not.toHaveBeenCalled();
      expect(pty.sendSpecialKeys).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        submitted: false,
        failureReason: expect.stringContaining('terminal-sendable'),
      });
    } finally {
      removeClaudeKeybindings();
    }
  });

  it('claude-code: CLAUDE_CODE_SUBMIT_KEY env overrides the submit key', async () => {
    const adapter = createClaudeCodeAdapter('/bin/claude');
    removeClaudeKeybindings();
    process.env.CLAUDE_CODE_SUBMIT_KEY = 'meta+enter';
    try {
      const pty = makeTmuxPty();
      await adapter.writeInput(pty, MULTILINE);

      // Enter still submits by default here, so soft-newlines stay backslashed;
      // only the final submit honours the override.
      expect(pty.sendSpecialKeys.mock.calls.at(-1)).toEqual(['M-Enter']);
    } finally {
      delete process.env.CLAUDE_CODE_SUBMIT_KEY;
    }
  });

  it.each(PASTE_BUFFER_ADAPTERS)('%s: single pasteText(whole) + delayed Enter, no sendText', async (_name, adapter) => {
    // Coco's tmux path uses load-buffer + paste-buffer -d (PtyHandle.pasteText)
    // for the whole content, then a single delayed Enter. tmux wraps in
    // bracketed-paste markers automatically when the Ink TUI has them on.
    const pty = makeTmuxPty();
    await adapter.writeInput(pty, MULTILINE);
    expect(pty.pasteText).toHaveBeenCalledWith(MULTILINE);
    expect(pty.sendText).not.toHaveBeenCalled();
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
  });
});

describe('pressComposerSubmit: claude-code parked-draft rescue', () => {
  it('tmux: sends plain Enter with the default binding', () => {
    const adapter = createClaudeCodeAdapter('/bin/claude');
    removeClaudeKeybindings();
    const pty = makeTmuxPty();
    expect(adapter.pressComposerSubmit?.(pty)).toBe(true);
    expect(pty.sendSpecialKeys).toHaveBeenCalledTimes(1);
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
  });

  it('raw PTY: writes CR with the default binding', () => {
    const adapter = createClaudeCodeAdapter('/bin/claude');
    removeClaudeKeybindings();
    const pty = makeRawPty();
    expect(adapter.pressComposerSubmit?.(pty)).toBe(true);
    expect(pty.write).toHaveBeenCalledWith('\r');
  });

  it('tmux: honours CLAUDE_CODE_SUBMIT_KEY without a bare Enter', () => {
    const adapter = createClaudeCodeAdapter('/bin/claude');
    removeClaudeKeybindings();
    process.env.CLAUDE_CODE_SUBMIT_KEY = 'meta+enter';
    try {
      const pty = makeTmuxPty();
      expect(adapter.pressComposerSubmit?.(pty)).toBe(true);
      expect(pty.sendSpecialKeys).toHaveBeenCalledWith('M-Enter');
      expect(pty.sendSpecialKeys).not.toHaveBeenCalledWith('Enter');
    } finally {
      delete process.env.CLAUDE_CODE_SUBMIT_KEY;
    }
  });

  it('tmux: Enter remapped to newline sends the bound meta+enter submit key', () => {
    const adapter = createClaudeCodeAdapter('/bin/claude');
    writeClaudeKeybindings({ 'meta+enter': 'chat:submit', enter: 'chat:newline' });
    try {
      const pty = makeTmuxPty();
      expect(adapter.pressComposerSubmit?.(pty)).toBe(true);
      expect(pty.sendSpecialKeys).toHaveBeenCalledWith('M-Enter');
      expect(pty.sendSpecialKeys).not.toHaveBeenCalledWith('Enter');
    } finally {
      removeClaudeKeybindings();
    }
  });

  it('raw PTY: remapped alt+enter submit becomes the ESC-prefix sequence', () => {
    const adapter = createClaudeCodeAdapter('/bin/claude');
    writeClaudeKeybindings({ 'alt+enter': 'chat:submit', enter: 'chat:newline' });
    try {
      const pty = makeRawPty();
      expect(adapter.pressComposerSubmit?.(pty)).toBe(true);
      expect(pty.write).toHaveBeenCalledWith('\x1b\r');
    } finally {
      removeClaudeKeybindings();
    }
  });

  it('returns false and sends nothing when no terminal-sendable submit key exists', () => {
    const adapter = createClaudeCodeAdapter('/bin/claude');
    writeClaudeKeybindings({ enter: 'chat:newline' });
    try {
      const pty = makeTmuxPty();
      expect(adapter.pressComposerSubmit?.(pty)).toBe(false);
      expect(pty.sendSpecialKeys).not.toHaveBeenCalled();
    } finally {
      removeClaudeKeybindings();
    }
  });

  it('returns false when the backend cannot confirm the send', () => {
    const adapter = createClaudeCodeAdapter('/bin/claude');
    removeClaudeKeybindings();
    const pty = { ...makeTmuxPty(), sendSpecialKeys: vi.fn(() => false) } satisfies PtyHandle;
    expect(adapter.pressComposerSubmit?.(pty)).toBe(false);
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
  });
});

describe('writeInput: multiline, non-tmux mode', () => {
  it.each(PLAIN_ADAPTERS)('%s: write(content) + CR', async (_name, adapter) => {
    const pty = makeRawPty();
    await adapter.writeInput(pty, MULTILINE);
    const allWritten = pty.write.mock.calls.map(c => c[0]).join('');
    expect(allWritten).toBe(MULTILINE + '\r');
  });

  it.each(BRACKETED_PASTE_FALLBACK_ADAPTERS)('%s: wraps in bracketed paste + CR', async (_name, adapter) => {
    const pty = makeRawPty();
    await adapter.writeInput(pty, MULTILINE);
    const allWritten = pty.write.mock.calls.map(c => c[0]).join('');
    expect(allWritten).toContain('\x1b[200~');
    expect(allWritten).toContain(MULTILINE);
    expect(allWritten).toContain('\x1b[201~');
    expect(allWritten.endsWith('\r')).toBe(true);
  });
});

describe('writeInput: multiline preserves unicode and session IDs', () => {
  it.each(PLAIN_ADAPTERS)('%s: content round-trips intact in one sendText (tmux)', async (_name, adapter) => {
    const pty = makeTmuxPty();
    const followUp = '帮我看看\n\nSession ID: dece91fd-abc';
    await adapter.writeInput(pty, followUp);

    const payloads = [
      ...pty.sendText.mock.calls.map(c => c[0]),
      ...pty.pasteText.mock.calls.map(c => c[0]),
    ];
    expect(payloads).toContain(followUp);
    expect(pty.sendSpecialKeys).toHaveBeenLastCalledWith('Enter');
  });

  it('claude-code: whole content round-trips via sendBracketedPaste intact (tmux)', async () => {
    const pty = makeTmuxPty();
    const followUp = '帮我看看\n\nSession ID: dece91fd-abc';
    await CLAUDE_CODE_ADAPTER[1].writeInput(pty, followUp);

    expect(pty.sendBracketedPaste).toHaveBeenCalledExactlyOnceWith(followUp);
    expect(pty.sendText).not.toHaveBeenCalled();
    expect(pty.sendSpecialKeys).toHaveBeenLastCalledWith('Enter');
  });

  it('claude-code (keyed fallback): each non-empty line round-trips via sendText (tmux)', async () => {
    const pty = makeKeyedTmuxPty();
    const followUp = '帮我看看\n\nSession ID: dece91fd-abc';
    await CLAUDE_CODE_ADAPTER[1].writeInput(pty, followUp);

    expect(pty.sendText).toHaveBeenCalledWith('帮我看看');
    expect(pty.sendText).toHaveBeenCalledWith('Session ID: dece91fd-abc');
    expect(pty.sendSpecialKeys).toHaveBeenLastCalledWith('Enter');
  });

  it.each(PASTE_BUFFER_ADAPTERS)('%s: whole content round-trips via pasteText intact (tmux)', async (_name, adapter) => {
    const pty = makeTmuxPty();
    const followUp = '帮我看看\n\nSession ID: dece91fd-abc';
    await adapter.writeInput(pty, followUp);

    expect(pty.pasteText).toHaveBeenCalledWith(followUp);
    expect(pty.sendSpecialKeys).toHaveBeenLastCalledWith('Enter');
  });

});

// =========================================================================
// 3. supportsTypeAhead flag
// =========================================================================

describe('supportsTypeAhead flag', () => {
  it('claude-code: true', () => {
    expect(createClaudeCodeAdapter('/bin/claude').supportsTypeAhead).toBe(true);
  });

  it('coco: true (0.120.32+ parks submit-while-busy in its TUI queue, dequeues at idle)', () => {
    expect(createCocoAdapter('/bin/coco').supportsTypeAhead).toBe(true);
  });

  it('codex: true (0.134.0+ parks submit-while-busy, writes rollout user event at dequeue time)', () => {
    expect(createCodexAdapter('/bin/codex').supportsTypeAhead).toBe(true);
  });

  it('genius: true (Claude-family queue accepts follow-up input after startup)', () => {
    expect(createGeniusAdapter('/bin/genius').supportsTypeAhead).toBe(true);
  });

  it('pi: true (0.80.6+ Message Queue steers submit-while-busy; JSONL transcript boundary makes attribution correct)', () => {
    expect(createPiAdapter('/bin/pi').supportsTypeAhead).toBe(true);
  });

  it('pi: exposes its busy line as the explicit busy marker', () => {
    const adapter = createPiAdapter('/bin/pi');
    // Pre-1.0 builds.
    expect(adapter.busyPattern?.test('⠙ Working...')).toBe(true);
    // Pi 1.3.0: spinner frame + bare `Working` in the editor's top border.
    expect(adapter.busyPattern?.test(`── ⠴ Working ${'─'.repeat(40)}`)).toBe(true);
    expect(adapter.busyPattern?.test(' ⠏ Working')).toBe(true);
    expect(adapter.busyPattern?.test('已完成，等待下一条输入')).toBe(false);
    expect(adapter.busyPattern?.test('Working through the implementation')).toBe(false);
    expect(adapter.busyPattern?.test('── Working ──')).toBe(false);
  });

  it('pi: does not squash queued botmux turns (one card per Lark turn; steer merge reconciled by the bridge queue)', () => {
    expect(createPiAdapter('/bin/pi').mergeQueuedInput).toBeUndefined();
  });

  it('non-pi type-ahead adapters do not squash queued botmux turns', () => {
    expect(createClaudeCodeAdapter('/bin/claude').mergeQueuedInput).toBeUndefined();
    expect(createCocoAdapter('/bin/coco').mergeQueuedInput).toBeUndefined();
    expect(createCodexAdapter('/bin/codex').mergeQueuedInput).toBeUndefined();
  });

  it.each(PLAIN_ADAPTERS.filter(([name]) => name !== 'codex' && name !== 'genius'))('%s: undefined (default behavior)', (_name, adapter) => {
    expect(adapter.supportsTypeAhead).toBeUndefined();
  });

  it('hermes: supportsTypeAhead undefined even though writeInput uses pasteText', () => {
    // Hermes moved to PASTE_BUFFER_ADAPTERS (write mechanics) without opting
    // into type-ahead: the adapter still relies on deferFirstPromptTimeoutUntilReady.
    expect(createHermesAdapter('/bin/hermes').supportsTypeAhead).toBeUndefined();
  });
});

describe('reliableTurnTerminal capability', () => {
  it('is enabled only for the first transcript-backed meeting consumers', () => {
    // Claude completion is derived from non-tool stop_reason / turn_duration
    // JSONL markers, never from its prompt-looking screen-idle edge.
    expect(createClaudeCodeAdapter('/bin/claude').reliableTurnTerminal).toBe(true);
    expect(createCodexAdapter('/bin/codex').reliableTurnTerminal).toBe(true);
    expect(createTraexAdapter('/bin/traex').reliableTurnTerminal).toBe(true);
    expect(createGrokAdapter('/bin/grok').reliableTurnTerminal).toBe(true);
    // Relay/Seed 是 Claude Code 的 fork，落盘 JSONL 与 Claude Code 同构（同样的
    // `stop_reason:end_turn` + system 回合标记），兑现同一份 turn-terminal 契约，
    // 故与 claude-code 一样 opt-in——让 relay/seed 系 bot 能当会议 agent。
    expect(createRelayAdapter('/bin/relay').reliableTurnTerminal).toBe(true);
    expect(createSeedAdapter('/bin/seed').reliableTurnTerminal).toBe(true);
    expect(createCocoAdapter('/bin/coco').reliableTurnTerminal).toBeUndefined();
    // Pi supports type-ahead but NOT reliableTurnTerminal: it holds no session
    // fd (append short open/close) and a custom-terminate turn has no on-disk
    // boundary, so it cannot make the always-on-disk end-of-turn promise
    // durable delivery requires. Type-ahead does not need it (see pi.ts).
    expect(createPiAdapter('/bin/pi').reliableTurnTerminal).toBeUndefined();
  });
});

// =========================================================================
// 4. Edge cases
// =========================================================================

describe('writeInput: edge cases', () => {
  it.each(ALL_ADAPTERS)('%s: empty string still submits Enter (tmux)', async (_name, adapter) => {
    const pty = makeTmuxPty();
    await adapter.writeInput(pty, '');
    if (_name === 'codex') expect(pty.submitBracketedPaste).toHaveBeenCalledExactlyOnceWith('');
    else expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
  });

  // #1504 regression: exactly ONE Enter per write. A second Enter on a
  // queued follow-up is Cursor's "steer" — it detaches a running shell tool
  // into a background task whose completion later makes Cursor inject a
  // synthetic "Briefly inform the user about the task result…" turn (the
  // "auto-continue after final" symptom), and it races the follow-ups panel
  // re-render (lost Enter → message parked at "enter steer"). Cursor submits a
  // queued follow-up by itself at the turn boundary, so one Enter is enough.
  it('cursor: submits with a single Enter in tmux (no follow-up steer)', async () => {
    vi.useFakeTimers();
    try {
      const adapter = createCursorAdapter('/bin/cursor-agent');
      const pty = makeTmuxPty();
      const write = adapter.writeInput(pty, 'queue this turn');
      await flushFakeTimers();
      await write;

      expect(pty.sendText).toHaveBeenCalledWith('queue this turn');
      expect(pty.sendSpecialKeys.mock.calls).toEqual([
        ['Enter'],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cursor: submits with a single Enter in raw PTY mode (no follow-up steer)', async () => {
    vi.useFakeTimers();
    try {
      const adapter = createCursorAdapter('/bin/cursor-agent');
      const pty = makeRawPty();
      const write = adapter.writeInput(pty, 'queue raw turn');
      await flushFakeTimers();
      await write;

      expect(pty.write.mock.calls.map(c => c[0])).toEqual([
        'queue raw turn',
        '\r',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cursor: a multi-line type-ahead message still ends with exactly one Enter', async () => {
    vi.useFakeTimers();
    try {
      const adapter = createCursorAdapter('/bin/cursor-agent');
      const pty = makeTmuxPty();
      const write = adapter.writeInput(pty, '<botmux_routing>\nline two\n</botmux_routing>');
      await flushFakeTimers();
      await write;

      // Soft newlines are C-j; the only Enter is the final submit.
      expect(pty.sendSpecialKeys.mock.calls.filter(c => c[0] === 'Enter')).toHaveLength(1);
      expect(pty.sendSpecialKeys.mock.calls.filter(c => c[0] === 'C-j')).toHaveLength(2);
      expect(pty.sendSpecialKeys.mock.calls[pty.sendSpecialKeys.mock.calls.length - 1]).toEqual(['Enter']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('kimi: settles only the first write for each backend instance', async () => {
    vi.useFakeTimers();
    try {
      const adapter = createKimiAdapter('/bin/kimi');
      const pty = makeTmuxPty();

      const first = adapter.writeInput(pty, 'first');
      expect(pty.pasteText).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(Math.round(250 * TIME_SCALE));
      expect(pty.pasteText).toHaveBeenCalledOnce();
      await flushFakeTimers();
      await first;

      const second = adapter.writeInput(pty, 'second');
      expect(pty.pasteText).toHaveBeenCalledTimes(2);
      await flushFakeTimers();
      await second;
    } finally {
      vi.useRealTimers();
    }
  });

  it('kimi: treats a side-effecting false paste result as assume-issued', async () => {
    const adapter = createKimiAdapter('/bin/kimi');
    const pasted: string[] = [];
    const pty = {
      write: vi.fn(),
      pasteText: vi.fn((content: string) => {
        pasted.push(content);
        return false;
      }),
      sendSpecialKeys: vi.fn(),
    } satisfies PtyHandle;

    const result = await adapter.writeInput(pty, MULTILINE);

    expect(pasted).toEqual([MULTILINE]);
    expect(pty.pasteText).toHaveBeenCalledTimes(1);
    expect(pty.sendSpecialKeys).toHaveBeenCalledTimes(1);
    expect(result).toBeUndefined();
  });

  it('kimi: treats a side-effecting false Enter result as assume-issued', async () => {
    const adapter = createKimiAdapter('/bin/kimi');
    const submittedKeys: string[] = [];
    const pty = {
      write: vi.fn(),
      pasteText: vi.fn(),
      sendSpecialKeys: vi.fn((...keys: string[]) => {
        submittedKeys.push(...keys);
        return false;
      }),
    } satisfies PtyHandle;

    const result = await adapter.writeInput(pty, MULTILINE);

    expect(pty.pasteText).toHaveBeenCalledTimes(1);
    expect(submittedKeys).toEqual(['Enter']);
    expect(pty.sendSpecialKeys).toHaveBeenCalledTimes(1);
    expect(result).toBeUndefined();
  });

  it('kimi: sends large prompts through pasteText instead of argv-bound sendText', async () => {
    const adapter = createKimiAdapter('/bin/kimi');
    const pty = makeTmuxPty();
    const content = 'routing-context\n' + 'x'.repeat(64 * 1024);

    const result = await adapter.writeInput(pty, content);

    expect(pty.pasteText).toHaveBeenCalledWith(content);
    expect(pty.sendText).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
  });

  it('kimi: does not retry when paste transport throws after a side effect', async () => {
    const adapter = createKimiAdapter('/bin/kimi');
    const pasted: string[] = [];
    const pty = {
      write: vi.fn(),
      pasteText: vi.fn((content: string) => {
        pasted.push(content);
        throw new Error('confirmation timed out');
      }),
      sendSpecialKeys: vi.fn(),
    } satisfies PtyHandle;

    const result = await adapter.writeInput(pty, MULTILINE);

    expect(pasted).toEqual([MULTILINE]);
    expect(pty.pasteText).toHaveBeenCalledTimes(1);
    expect(pty.sendSpecialKeys).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
  });

  it('kimi: raw PTY false writes remain assume-issued instead of clean non-submit', async () => {
    const adapter = createKimiAdapter('/bin/kimi');
    const writes: string[] = [];
    const pty = {
      write: vi.fn((data: string) => {
        writes.push(data);
        return false;
      }),
    } satisfies PtyHandle;

    const result = await adapter.writeInput(pty, MULTILINE);

    expect(writes).toEqual([
      `\x1b[200~${MULTILINE}\x1b[201~`,
      '\r',
    ]);
    expect(pty.write).toHaveBeenCalledTimes(2);
    expect(result).toBeUndefined();
  });

  it('claude-code (keyed fallback): image path in multiline still types via sendText', async () => {
    const pty = makeKeyedTmuxPty();
    const adapter = createClaudeCodeAdapter('/bin/claude');
    await adapter.writeInput(pty, 'check /tmp/a.png\n\nSession ID: x');
    expect(pty.pasteText).not.toHaveBeenCalled();
    expect(pty.sendText).toHaveBeenCalledWith('check /tmp/a.png');
    expect(pty.sendText).toHaveBeenCalledWith('Session ID: x');
    expect(pty.sendSpecialKeys).toHaveBeenLastCalledWith('Enter');
  });

  it('claude-code (keyed fallback): chunks one long Unicode line into paced UTF-8-safe sends', async () => {
    const pty = makeKeyedTmuxPty();
    const adapter = createClaudeCodeAdapter('/bin/claude');
    const content = `<user_message>${'中文🙂abc'.repeat(80)}</user_message>`;

    await adapter.writeInput(pty, content);

    const chunks = pty.sendText.mock.calls.map(call => call[0]);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(content);
    expect(chunks.every(chunk => Buffer.byteLength(chunk, 'utf8') <= CLAUDE_INPUT_CHUNK_BYTES)).toBe(true);
    expect(pty.sendSpecialKeys).toHaveBeenLastCalledWith('Enter');
    expect(pty.pasteText).not.toHaveBeenCalled();
  });

  it('chunkTextByUtf8Bytes never splits surrogate pairs and round-trips exactly', () => {
    const content = '甲🙂e\u0301乙🚀'.repeat(20);
    const chunks = chunkTextByUtf8Bytes(content, 11);
    expect(chunks.join('')).toBe(content);
    expect(chunks.every(chunk => Buffer.byteLength(chunk, 'utf8') <= 11)).toBe(true);
    expect(chunks.every(chunk => !/[\uD800-\uDBFF]$/.test(chunk))).toBe(true);
    expect(chunks.every(chunk => !/^[\uDC00-\uDFFF]/.test(chunk))).toBe(true);
  });
});

describe('claude-code writeInput submission confirmation', () => {
  function makeClaudeJsonlPaths(prefix: string): { oldPath: string; newPath: string } {
    const projectDir = join(homedir(), '.claude', 'projects', `-${prefix}-project`);
    mkdirSync(projectDir, { recursive: true });
    const oldPath = join(projectDir, 'old-session.jsonl');
    const newPath = join(projectDir, 'new-session.jsonl');
    writeFileSync(oldPath, '');
    return { oldPath, newPath };
  }

  function writeClaudePidFile(pid: number, body: Record<string, unknown>): void {
    const dir = join(homedir(), '.claude', 'sessions');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ pid, ...body }));
  }

  function makeJsonlForSession(prefix: string, sessionId: string, cwd: string): string {
    const projectHash = cwd.replace(/[^A-Za-z0-9-]/g, '-');
    const projectDir = join(homedir(), '.claude', 'projects', projectHash);
    mkdirSync(projectDir, { recursive: true });
    const path = join(projectDir, `${sessionId}.jsonl`);
    writeFileSync(path, '');
    return path;
  }

  it('follows a new Claude JSONL when the submitted user event lands there', async () => {
    const { oldPath, newPath } = makeClaudeJsonlPaths('follow-user');
    const adapter = createClaudeCodeAdapter('/bin/claude');
    let wroteNewTranscript = false;
    const pty: PtyHandle = {
      claudeJsonlPath: oldPath,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter' || wroteNewTranscript) return;
        wroteNewTranscript = true;
        writeFileSync(
          newPath,
          JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'hello from the moved session' } }) + '\n',
        );
      }),
    };

    const result = await adapter.writeInput(pty, 'hello from the moved session');

    expect(result).toBeUndefined();
    expect(pty.claudeJsonlPath).toBe(newPath);
    expect(pty.sendSpecialKeys).toHaveBeenCalledTimes(1);
  });

  it('recheck accepts one residual soft-newline backslash beside a genuine one', async () => {
    const { oldPath } = makeClaudeJsonlPaths('recheck-soft-newline-residue');
    const content = 'echo foo\\\nbar with enough content to identify the turn';
    const recorded = 'echo foo\\\\\nbar with enough content to identify the turn';
    const adapter = createClaudeCodeAdapter('/bin/claude');
    const pty: PtyHandle = {
      claudeJsonlPath: oldPath,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn(), // Every submit looks swallowed until recheck.
    };

    const result = await adapter.writeInput(pty, content);
    expect(result).toMatchObject({ submitted: false });

    writeFileSync(oldPath, JSON.stringify({
      type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: recorded },
    }) + '\n');
    expect((result as any).recheck()).toBe(true);
  });

  it('follows a new Claude JSONL when type-ahead is recorded as a queue enqueue', async () => {
    const { oldPath, newPath } = makeClaudeJsonlPaths('follow-queue');
    const adapter = createClaudeCodeAdapter('/bin/claude');
    let wroteNewTranscript = false;
    const pty: PtyHandle = {
      claudeJsonlPath: oldPath,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter' || wroteNewTranscript) return;
        wroteNewTranscript = true;
        writeFileSync(
          newPath,
          JSON.stringify({
            type: 'queue-operation',
            operation: 'enqueue',
            timestamp: new Date().toISOString(),
            content: 'queued prompt after session switch',
          }) + '\n',
        );
      }),
    };

    const result = await adapter.writeInput(pty, 'queued prompt after session switch');

    expect(result).toBeUndefined();
    expect(pty.claudeJsonlPath).toBe(newPath);
    expect(pty.sendSpecialKeys).toHaveBeenCalledTimes(1);
  });

  it('pid resolver: switches to Claude\'s authoritative session JSONL on entry', async () => {
    const cwd = '/tmp/pid-resolver-happy';
    const oldSessionId = '11111111-1111-4111-8111-111111111111';
    const newSessionId = '22222222-2222-4222-8222-222222222222';
    const oldPath = makeJsonlForSession('pid-resolver-happy', oldSessionId, cwd);
    const newPath = makeJsonlForSession('pid-resolver-happy', newSessionId, cwd);
    // Pid file already points at the rotated session — entry resolver should
    // re-pin to newPath, then the simulated submit lands there.
    writeClaudePidFile(7777, { sessionId: newSessionId, cwd });

    const adapter = createClaudeCodeAdapter('/bin/claude');
    const pty: PtyHandle = {
      claudeJsonlPath: oldPath,
      cliPid: 7777,
      cliCwd: cwd,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter') return;
        appendFileSync(
          newPath,
          JSON.stringify({ type: 'user', message: { role: 'user', content: 'rotated prompt body' } }) + '\n',
        );
      }),
    };

    const result = await adapter.writeInput(pty, 'rotated prompt body');

    expect(result).toEqual({ submitted: true, cliSessionId: newSessionId });
    expect(pty.claudeJsonlPath).toBe(newPath);
  });

  it('pid resolver: ignores file when cwd does not match (falls back to fingerprint)', async () => {
    const cwd = '/tmp/pid-resolver-cwd';
    const otherCwd = '/tmp/some-other-project';
    const oldSessionId = '33333333-3333-4333-8333-333333333333';
    const decoySessionId = '44444444-4444-4444-8444-444444444444';
    const oldPath = makeJsonlForSession('pid-resolver-cwd', oldSessionId, cwd);
    // pid file claims a session from a different cwd — resolver must reject it.
    writeClaudePidFile(8888, { sessionId: decoySessionId, cwd: otherCwd });

    const adapter = createClaudeCodeAdapter('/bin/claude');
    const pty: PtyHandle = {
      claudeJsonlPath: oldPath,
      cliPid: 8888,
      cliCwd: cwd,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter') return;
        appendFileSync(
          oldPath,
          JSON.stringify({ type: 'user', message: { role: 'user', content: 'submit on pinned path' } }) + '\n',
        );
      }),
    };

    const result = await adapter.writeInput(pty, 'submit on pinned path');

    expect(result).toBeUndefined();
    expect(pty.claudeJsonlPath).toBe(oldPath);
  });

  it('pid resolver: accepts cwd mismatch when procStart matches (worker cliCwd drift)', async () => {
    // Failure mode this guards against: a botmux session created with
    // workingDir=A is later resumed by a scheduled task with workingDir=B
    // (e.g. an ai-news cron). Claude itself was spawned in B but the loaded
    // session retains its original cwd=A, so the pid file reports cwd=A
    // while the worker's `cliCwd` is B. With strict cwd equality the
    // resolver rejects, the pinned JSONL stays at the wrong project hash,
    // and every submit hits the 20s "submit not confirmed" warning.
    // procStart matching against /proc/<pid>/stat is the strong signal that
    // the pid file belongs to the live process, so cwd disagreement should
    // be tolerated and the pid file's cwd believed.
    const workerCwd = '/tmp/pid-resolver-cwd-drift-worker';
    const claudeCwd = '/tmp/pid-resolver-cwd-drift-claude';
    const oldSessionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const rotatedSessionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const oldPath = makeJsonlForSession('pid-resolver-cwd-drift', oldSessionId, workerCwd);
    const rotatedPath = makeJsonlForSession('pid-resolver-cwd-drift', rotatedSessionId, claudeCwd);
    const fakePid = 31337;
    mkdirSync(`/proc/${fakePid}`, { recursive: true });
    writeFileSync(
      `/proc/${fakePid}/stat`,
      `${fakePid} (claude) S 1 1 1 0 -1 4194304 100 0 0 0 1 1 0 0 20 0 1 0 555555 12345 678 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n`,
    );
    writeClaudePidFile(fakePid, {
      sessionId: rotatedSessionId,
      cwd: claudeCwd,
      procStart: '555555',
    });

    const adapter = createClaudeCodeAdapter('/bin/claude');
    const pty: PtyHandle = {
      claudeJsonlPath: oldPath,
      cliPid: fakePid,
      cliCwd: workerCwd,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter') return;
        appendFileSync(
          rotatedPath,
          JSON.stringify({ type: 'user', message: { role: 'user', content: 'submit on rotated path' } }) + '\n',
        );
      }),
    };

    const result = await adapter.writeInput(pty, 'submit on rotated path');

    expect(result).toEqual({ submitted: true, cliSessionId: rotatedSessionId });
    expect(pty.claudeJsonlPath).toBe(rotatedPath);
  });

  it('pid resolver: ignores file when procStart does not match /proc/<pid>/stat', async () => {
    const cwd = '/tmp/pid-resolver-procstart';
    const oldSessionId = '55555555-5555-4555-8555-555555555555';
    const decoySessionId = '66666666-6666-4666-8666-666666666666';
    const oldPath = makeJsonlForSession('pid-resolver-procstart', oldSessionId, cwd);
    const fakePid = 42424;
    // Stage a fake /proc/<pid>/stat in the mocked fs so readProcStarttime
    // returns a starttime — procStart in the pid file deliberately differs,
    // so the resolver must reject the rotation.
    mkdirSync(`/proc/${fakePid}`, { recursive: true });
    writeFileSync(
      `/proc/${fakePid}/stat`,
      `${fakePid} (claude) S 1 1 1 0 -1 4194304 100 0 0 0 1 1 0 0 20 0 1 0 999999 12345 678 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n`,
    );
    writeClaudePidFile(fakePid, { sessionId: decoySessionId, cwd, procStart: '111' });

    const adapter = createClaudeCodeAdapter('/bin/claude');
    const pty: PtyHandle = {
      claudeJsonlPath: oldPath,
      cliPid: fakePid,
      cliCwd: cwd,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter') return;
        appendFileSync(
          oldPath,
          JSON.stringify({ type: 'user', message: { role: 'user', content: 'pinned despite stale procStart' } }) + '\n',
        );
      }),
    };

    const result = await adapter.writeInput(pty, 'pinned despite stale procStart');

    expect(result).toBeUndefined();
    expect(pty.claudeJsonlPath).toBe(oldPath);
  });

  it('pid resolver: re-reads pid file mid-flight when sessionId rotates between type and Enter', async () => {
    const cwd = '/tmp/pid-resolver-rotate';
    const startSessionId = '77777777-7777-4777-8777-777777777777';
    const rotatedSessionId = '88888888-8888-4888-8888-888888888888';
    const startPath = makeJsonlForSession('pid-resolver-rotate', startSessionId, cwd);
    const rotatedPath = makeJsonlForSession('pid-resolver-rotate', rotatedSessionId, cwd);
    // Initial pid file points at the starting session.
    writeClaudePidFile(9999, { sessionId: startSessionId, cwd });

    const adapter = createClaudeCodeAdapter('/bin/claude');
    const pty: PtyHandle = {
      claudeJsonlPath: startPath,
      cliPid: 9999,
      cliCwd: cwd,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter') return;
        // Simulate Claude rotating sessionId at submit time: the user line
        // lands in the rotated jsonl AND the pid file is updated. The
        // adapter must re-resolve and return the new id.
        writeClaudePidFile(9999, { sessionId: rotatedSessionId, cwd });
        appendFileSync(
          rotatedPath,
          JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'sent during rotation' } }) + '\n',
        );
      }),
    };

    const result = await adapter.writeInput(pty, 'sent during rotation');

    expect(result).toEqual({ submitted: true, cliSessionId: rotatedSessionId });
    expect(pty.claudeJsonlPath).toBe(rotatedPath);
    // Critically: the rotation must be detected on the FIRST Enter — no extra
    // retries, otherwise live users would see a multi-submit duplicate.
    expect(pty.sendSpecialKeys).toHaveBeenCalledTimes(1);
  });

  it('pid resolver: rejects a nested literal fingerprint in a pre-existing rotated transcript', async () => {
    const cwd = '/tmp/pid-resolver-nested-receipt';
    const startSessionId = '12121212-1212-4121-8121-121212121212';
    const rotatedSessionId = '34343434-3434-4343-8343-343434343434';
    const startPath = makeJsonlForSession('pid-resolver-nested-receipt', startSessionId, cwd);
    const rotatedPath = makeJsonlForSession('pid-resolver-nested-receipt', rotatedSessionId, cwd);
    const body = 'foo with enough content';
    const literal = `<pasted_content id="literal">\n${body}\n</pasted_content id="literal">`;
    const nested = `<pasted_content id="outer">\n${literal}\n</pasted_content id="outer">`;
    writeFileSync(rotatedPath, JSON.stringify({
      type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: nested },
    }) + '\n');
    writeClaudePidFile(9998, { sessionId: startSessionId, cwd });

    const adapter = createClaudeCodeAdapter('/bin/claude');
    const pty: PtyHandle = {
      claudeJsonlPath: startPath,
      cliPid: 9998,
      cliCwd: cwd,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key === 'Enter') writeClaudePidFile(9998, { sessionId: rotatedSessionId, cwd });
      }),
    };
    const result = await adapter.writeInput(pty, body);
    expect(result).toMatchObject({ submitted: false, cliSessionId: rotatedSessionId });
  });

  it('pid resolver: polls rotated JSONL from its own baseline when append follows pid update', async () => {
    // Keep the intended 800ms → 850ms ordering deterministic under full-suite
    // CPU pressure. With scaled real timers the gap is only 2.5ms, so the
    // shared event loop can cross the tiny observation window before running
    // the append callback and make this synchronous memfs test flaky.
    vi.useFakeTimers();
    try {
      const cwd = '/tmp/pid-resolver-rotate-delayed';
      const startSessionId = '99999999-9999-4999-8999-999999999999';
      const rotatedSessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const startPath = makeJsonlForSession('pid-resolver-rotate-delayed', startSessionId, cwd);
      const rotatedPath = makeJsonlForSession('pid-resolver-rotate-delayed', rotatedSessionId, cwd);
      // Make the starting transcript larger than the rotated one. A stale
      // baseByte from startPath would otherwise hide the delayed append.
      writeFileSync(startPath, `${'x'.repeat(4096)}\n`);
      writeClaudePidFile(12345, { sessionId: startSessionId, cwd });

      const adapter = createClaudeCodeAdapter('/bin/claude');
      let scheduledAppend = false;
      const pty: PtyHandle = {
        claudeJsonlPath: startPath,
        cliPid: 12345,
        cliCwd: cwd,
        write: vi.fn(),
        sendText: vi.fn(),
        sendSpecialKeys: vi.fn((key: string) => {
          if (key !== 'Enter' || scheduledAppend) return;
          scheduledAppend = true;
          writeClaudePidFile(12345, { sessionId: rotatedSessionId, cwd });
          // Scaled to match the adapter's (now BOTMUX_TIME_SCALE-shrunken)
          // confirm budget. The append deliberately follows the first 800ms
          // poll, then lands inside the rotated-path poll window.
          setTimeout(() => {
            appendFileSync(
              rotatedPath,
              JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'delayed append after pid rotate' } }) + '\n',
            );
          }, 850 * TIME_SCALE);
        }),
      };

      const resultPromise = adapter.writeInput(pty, 'delayed append after pid rotate');
      await flushFakeTimers();
      const result = await resultPromise;

      expect(result).toEqual({ submitted: true, cliSessionId: rotatedSessionId });
      expect(pty.claudeJsonlPath).toBe(rotatedPath);
      expect(pty.sendSpecialKeys).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pid resolver: missing pid file → falls back to fingerprint search', async () => {
    const { oldPath, newPath } = makeClaudeJsonlPaths('pid-resolver-missing');
    const adapter = createClaudeCodeAdapter('/bin/claude');
    let wroteNewTranscript = false;
    const pty: PtyHandle = {
      claudeJsonlPath: oldPath,
      cliPid: 6543, // No pid file written → resolver returns null
      cliCwd: '/tmp/pid-resolver-missing-cwd',
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter' || wroteNewTranscript) return;
        wroteNewTranscript = true;
        writeFileSync(
          newPath,
          JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'fallback by fingerprint' } }) + '\n',
        );
      }),
    };

    const result = await adapter.writeInput(pty, 'fallback by fingerprint');

    expect(result).toBeUndefined();
    expect(pty.claudeJsonlPath).toBe(newPath);
  });

  it('returns a recheck closure that recognises a slow-path submit (e.g. UserPromptSubmit hook delay)', async () => {
    // Simulates Claude where the in-band 4×800ms confirm budget runs out
    // (Enter sent, jsonl still empty), then a slow UserPromptSubmit hook
    // finally lets the user line land. The deferred recheck must spot it
    // and let the worker suppress the false-failure warning.
    const cwd = '/tmp/recheck-deferred';
    const sessionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const pinnedPath = makeJsonlForSession('recheck-deferred', sessionId, cwd);
    writeClaudePidFile(31337, { sessionId, cwd });

    const adapter = createClaudeCodeAdapter('/bin/claude');
    const pty: PtyHandle = {
      claudeJsonlPath: pinnedPath,
      cliPid: 31337,
      cliCwd: cwd,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn(),  // No append on Enter — simulates hook still running
    };

    const result = await adapter.writeInput(pty, 'slow hook still running');
    expect(result).toMatchObject({ submitted: false });
    const recheck = (result as any)?.recheck as () => boolean;
    expect(typeof recheck).toBe('function');
    expect(recheck()).toBe(false);  // Still nothing in the jsonl

    // Hook eventually lets the user line land in the pinned path.
    appendFileSync(
      pinnedPath,
      JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'slow hook still running' } }) + '\n',
    );
    expect(recheck()).toBe(true);  // Now the worker suppresses the warning
  });

  it('recheck confirms a prompt queued to a running subagent without pinning its transcript', async () => {
    // While the TUI views a running Task/Agent subagent, Claude hands the
    // prompt to that agent and records it only in <sid>/subagents/*.jsonl,
    // as a queued_command attachment written once the agent takes its next
    // step — typically after the in-band confirm budget has run out.
    const cwd = '/tmp/recheck-subagent';
    const sessionId = '5ab5ab5a-5ab5-45ab-85ab-5ab5ab5ab5ab';
    const pinnedPath = makeJsonlForSession('recheck-subagent', sessionId, cwd);
    writeClaudePidFile(31341, { sessionId, cwd });
    const subagentDir = join(dirname(pinnedPath), sessionId, 'subagents');
    mkdirSync(subagentDir, { recursive: true });
    const content = 'please also cover the retry path in the new test';

    const adapter = createClaudeCodeAdapter('/bin/claude');
    const pty: PtyHandle = {
      claudeJsonlPath: pinnedPath,
      cliPid: 31341,
      cliCwd: cwd,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn(),
    };

    const result = await adapter.writeInput(pty, content);
    expect(result).toMatchObject({ submitted: false });
    const recheck = (result as any)?.recheck as () => boolean;
    expect(recheck()).toBe(false);

    writeFileSync(join(subagentDir, 'agent-a0123456789abcdef.jsonl'), JSON.stringify({
      isSidechain: true,
      agentId: 'a0123456789abcdef',
      type: 'attachment',
      timestamp: new Date().toISOString(),
      attachment: { type: 'queued_command', prompt: content, origin: { kind: 'human' }, isMeta: true },
    }) + '\n');
    expect(recheck()).toBe(true);
    expect(pty.claudeJsonlPath).toBe(pinnedPath);
  });

  it('in-band confirmation never pins a transcript on a queued_command record', async () => {
    // Only the boolean recheck accepts queued_command records. The in-band
    // dir fallback and the last-resort fan-out pin what they match, so a
    // sibling pane's queued prompt with the same text must not move the bridge.
    const cwd = '/tmp/inband-queued-command';
    const sessionId = '6ac6ac6a-6ac6-46ac-86ac-6ac6ac6ac6ac';
    const pinnedPath = makeJsonlForSession('inband-queued-command', sessionId, cwd);
    writeClaudePidFile(31342, { sessionId, cwd });
    const siblingPath = join(dirname(pinnedPath), '7bd7bd7b-7bd7-47bd-87bd-7bd7bd7bd7bd.jsonl');
    const content = 'please also cover the retry path in the sibling pane';

    const adapter = createClaudeCodeAdapter('/bin/claude');
    let wroteSibling = false;
    const pty: PtyHandle = {
      claudeJsonlPath: pinnedPath,
      cliPid: 31342,
      cliCwd: cwd,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter' || wroteSibling) return;
        wroteSibling = true;
        writeFileSync(siblingPath, JSON.stringify({
          type: 'attachment',
          timestamp: new Date().toISOString(),
          attachment: { type: 'queued_command', prompt: content, commandMode: 'prompt', origin: { kind: 'human' } },
        }) + '\n');
      }),
    };

    const result = await adapter.writeInput(pty, content);
    expect(result).toMatchObject({ submitted: false });
    expect(pty.claudeJsonlPath).toBe(pinnedPath);
    // Positive control: the record is visible to the boolean recheck.
    expect(((result as any)?.recheck as () => boolean)()).toBe(true);
    expect(pty.claudeJsonlPath).toBe(pinnedPath);
  });

  it('extractMessageContentForFingerprint strips envelopes and metadata to isolate user payload', () => {
    const prompt = `<botmux_reminder>发给你的消息至少 botmux send 回应一次,别沉默;发什么、发几条你自己判断。只有根本不是发给你的消息才让 final 只输出 BOTMUX_NOTHING_TO_SEND</botmux_reminder>

<user_message>
[用户引用了消息 用 botmux quoted om_123456 查看]
[来自 协作Bot 的 @mention]
19e7f5f94 复验通过，14 可以关闭，本轮设计复验收口。
</user_message>`;

    const payload = extractMessageContentForFingerprint(prompt);
    expect(payload).toBe('19e7f5f94 复验通过，14 可以关闭，本轮设计复验收口。');

    const fp = makeSubmitFingerprint(prompt, 30);
    expect(fp).toBe('19e7f5f94 复验通过，14 可以关闭，本轮设计复验收口。'.substring(0, 30));
    expect(fp).not.toContain('botmux_reminder');
  });

  it('extractMessageContentForFingerprint strips English metadata headers and hook mode context blocks', () => {
    // English metadata headers
    const enPrompt = `<user_message>
[@mention from ReviewerBot]
[User quoted a message — run \`botmux quoted om_123456\` to view it]
Please review this implementation.
</user_message>`;
    expect(extractMessageContentForFingerprint(enPrompt)).toBe('Please review this implementation.');

    // Hook mode context blocks (no <user_message> wrapper)
    const hookPrompt = `<role context="group" chat_id="oc_123">Software Engineer</role>

<summary_memory>
Read summary.md first.
</summary_memory>

<whiteboard id="wb_123" hint="whiteboard">
Active whiteboard content
</whiteboard>

<chat_context_policy>Group chat context policy</chat_context_policy>

<chat_context source="lark" trust="untrusted">
  <name>Project Group</name>
</chat_context>

<botmux_lark_tool>
  lark-cli defaults to the current bot.
</botmux_lark_tool>

Fix the test suite failure on CI

<sender type="user" id="ou_123" />
<attachments hint="attachments">test.log</attachments>`;

    const hookPayload = extractMessageContentForFingerprint(hookPrompt);
    expect(hookPayload).toBe('Fix the test suite failure on CI');
    expect(hookPayload).not.toContain('summary_memory');
    expect(hookPayload).not.toContain('chat_context');
    expect(hookPayload).not.toContain('whiteboard');
    expect(hookPayload).not.toContain('attachments');
    expect(hookPayload).not.toContain('botmux_lark_tool');

    // ReDoS safety on unclosed <user_message>
    const unclosed = '<user_message>'.repeat(3000) + 'safe content';
    const t0 = Date.now();
    const res = extractMessageContentForFingerprint(unclosed);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(100);
    expect(res).toContain('safe content');
  });

  it('extractMessageContentForFingerprint strips the follow-up <botmux_formatting> block without an envelope', () => {
    // #2716: bare transcript / hook fallback shapes carry no <user_message>;
    // the new follow-up-only block must be isolated from the user payload just
    // like <botmux_reminder>, instead of taking over the 30-char fingerprint of
    // a short message.
    const bare = '继续\n\n<botmux_formatting>短进度优先纯文本；强调仅包短词或无中文标点的短语，标点和后文放在 `**` 外。</botmux_formatting>';
    expect(extractMessageContentForFingerprint(bare)).toBe('继续');
    expect(makeSubmitFingerprint(bare, 30)).toBe('继续');

    const ledByFormatting = '<botmux_formatting>短进度优先纯文本。</botmux_formatting>\n\n<user_message>\n继续看一下\n</user_message>';
    expect(extractMessageContentForFingerprint(ledByFormatting)).toBe('继续看一下');

    // Hook-mode opening blocks previously missing from BOTMUX_ENVELOPE_TAGS +
    // <botmux_task> tag unwrapping (preserving task body without <user_message>).
    const hookOpening = [
      '<project_group_mode>Project mode rules</project_group_mode>',
      '<botmux_steward>Steward hint</botmux_steward>',
      '<botmux_group_join>Group join context</botmux_group_join>',
      '<shared_group_context>Recent chat history</shared_group_context>',
      '<botmux_task trusted="true">Deploy service A</botmux_task>',
      '<botmux_link_refs>L1=https://example.test</botmux_link_refs>',
      '<botmux_skills mode="priority">- deploy</botmux_skills>',
    ].join('\n\n');
    expect(extractMessageContentForFingerprint(hookOpening)).toBe('Deploy service A');

    // Malformed `<role <foo>` or `<role/bar>` prose must not delete user text,
    // and repeated unclosed `<botmux_task` must stay strictly O(N).
    expect(extractMessageContentForFingerprint('compare <role <foo> ok')).toBe('compare <role <foo> ok');
    expect(extractMessageContentForFingerprint('path <role/bar> ok')).toBe('path <role/bar> ok');
    const tTask = Date.now();
    const taskSoup = '<botmux_task a='.repeat(40000) + 'payload';
    expect(extractMessageContentForFingerprint(taskSoup)).toContain('payload');
    expect(Date.now() - tTask).toBeLessThan(500);
  });

  it('stripBotmuxEnvelopeBlocks stays linear and preserves later blocks on malformed tag soup', () => {
    // An unclosed recognized open tag must NOT make the scanner give up: later,
    // independent well-formed blocks are still stripped (a naive "break on
    // missing close tag" would wrongly keep the attachments block).
    const unclosedThenBlock =
      '<summary_memory>unclosed head <attachments hint="x">attached</attachments>\nReal user prompt';
    expect(extractMessageContentForFingerprint(unclosedThenBlock)).toBe(
      '<summary_memory>unclosed head \nReal user prompt',
    );

    // Repeated recognized open tags without close tags: dead-tag short-circuit
    // keeps the scan linear (old scanner did an indexOf-to-tail per occurrence,
    // ~3s at 80k repeats). Payload after the soup is preserved.
    const openTagSoup = '<summary_memory>x'.repeat(80000) + '\nReal user prompt';
    let t0 = Date.now();
    const soupRes = extractMessageContentForFingerprint(openTagSoup);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(soupRes).toContain('Real user prompt');

    // A long run of bare '<' followed by a single delimiter: '<' terminates the
    // tag-name scan so each '<' costs O(1) (old scanner: ~18s at 120k '<').
    const angleRun = '<'.repeat(120000) + ' > payload';
    t0 = Date.now();
    extractMessageContentForFingerprint(angleRun);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('extractMessageContentForFingerprint fingerprint begins at user payload over well-formed hook blocks', () => {
    // Realistic opening/follow-up hook-mode PTY shape: attributed/self-closing
    // pre-user blocks, mixed with an unclosed-tag-in-payload edge, then payload.
    const ptyText = `<role context="group">Engineer</role>

<summary_memory>
Read summary.md first.
</summary_memory>

<chat_context_policy>policy text</chat_context_policy>

<chat_context source="lark" trust="untrusted" fetch_status="ok">
  <name>Review group</name>
</chat_context>

Fix the failing test now
<sender type="user" open_id="ou_x" />`;
    expect(extractMessageContentForFingerprint(ptyText)).toBe('Fix the failing test now');
  });

  it('makeSubmitFingerprint generates distinct fingerprints for prompts with identical botmux_reminder envelopes', () => {
    const reminder = '<botmux_reminder>发给你的消息至少 botmux send 回应一次,别沉默;发什么、发几条你自己判断。只有根本不是发给你的消息才让 final 只输出 BOTMUX_NOTHING_TO_SEND</botmux_reminder>';
    const promptA = `${reminder}\n\n<user_message>First user instruction for session A</user_message>`;
    const promptB = `${reminder}\n\n<user_message>Second user instruction for session B</user_message>`;

    const fpA = makeSubmitFingerprint(promptA);
    const fpB = makeSubmitFingerprint(promptB);

    expect(fpA).not.toBe(fpB);
    expect(fpA).toContain('First user instruction');
    expect(fpB).toContain('Second user instruction');
  });

  it('makeSubmitFingerprint sanitizes invisible characters and CRLF to match normalized jsonl content', () => {
    const raw = '<user_message>clean\u200B line one\r\nsecond\uFEFF line</user_message>';
    const fp = makeSubmitFingerprint(raw, 30);
    expect(fp).toBeDefined();
    expect(fp).not.toContain('\u200B');
    expect(fp).not.toContain('\uFEFF');
    expect(fp).not.toContain('\r');
    expect(fp).toContain('clean line one');
  });

  it('writeInput sanitizes CRLF and invisible characters before typing into tmux pane', async () => {
    const cwd = '/tmp/sanitized-input';
    const sessionId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const path = makeJsonlForSession('sanitized-input', sessionId, cwd);
    writeClaudePidFile(44444, { sessionId, cwd });

    const adapter = createClaudeCodeAdapter('/bin/claude');
    const sentChunks: string[] = [];
    const pty: PtyHandle = {
      claudeJsonlPath: path,
      cliPid: 44444,
      cliCwd: cwd,
      write: vi.fn(),
      sendText: vi.fn((chunk: string) => {
        sentChunks.push(chunk);
      }),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key === 'Enter') {
          appendFileSync(
            path,
            JSON.stringify({ type: 'user', message: { role: 'user', content: 'clean line 1\nclean line 2' } }) + '\n',
          );
        }
      }),
    };

    // Prompt contains Windows CRLF (\r\n) and invisible zero-width space (\u200B) and BOM (\uFEFF)
    const rawContent = 'clean\u200B line 1\r\nclean\uFEFF line 2';
    const result = await adapter.writeInput(pty, rawContent);

    expect(result).toEqual({ submitted: true, cliSessionId: sessionId });
    // Verify no \r was sent via sendText
    for (const chunk of sentChunks) {
      expect(chunk).not.toContain('\r');
      expect(chunk).not.toContain('\u200B');
      expect(chunk).not.toContain('\uFEFF');
    }
  });

  it('writeInput confirms submit via fingerprint when prompt contains zero-width characters in first 30 chars', async () => {
    const { oldPath, newPath } = makeClaudeJsonlPaths('sanitized-fp-rotation');
    const adapter = createClaudeCodeAdapter('/bin/claude');

    // Raw prompt has zero-width space inside the first 30 chars of payload
    const rawPrompt = '<user_message>clean\u200B prefix payload line</user_message>';
    const sanitizedPrompt = sanitizeClaudeInput(rawPrompt);

    let wroteNewTranscript = false;
    const pty: PtyHandle = {
      claudeJsonlPath: oldPath,
      cliPid: 98765, // No pid file -> falls back to fingerprint search
      cliCwd: '/tmp/sanitized-fp-cwd',
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter' || wroteNewTranscript) return;
        wroteNewTranscript = true;
        // Claude writes sanitized content into newPath
        writeFileSync(
          newPath,
          JSON.stringify({
            type: 'user',
            timestamp: new Date().toISOString(),
            message: { role: 'user', content: sanitizedPrompt },
          }) + '\n',
        );
      }),
    };

    const result = await adapter.writeInput(pty, rawPrompt);
    expect(result).toBeUndefined();
    // Successfully confirmed via fingerprint and repointed claudeJsonlPath to newPath
    expect(pty.claudeJsonlPath).toBe(newPath);
  });

  it('writeInput confirms a pasted transcript after Claude strips U+2060–U+2064', async () => {
    const { oldPath, newPath } = makeClaudeJsonlPaths('sanitized-invisible-format-chars');
    const adapter = createClaudeCodeAdapter('/bin/claude');
    const rawPrompt = '<user_message>clean\u2061\u2062\u2063\u2064 prefix payload line</user_message>';
    // Model the CLI's observed on-disk behaviour independently of botmux's
    // sanitizer; otherwise this regression cannot catch a missing character.
    const recordedPrompt = rawPrompt.replace(/[\u2060-\u2064]/g, '');
    const recorded = `<pasted_content id="paste-invisible">\n${recordedPrompt}\n</pasted_content id="paste-invisible">`;

    let wroteNewTranscript = false;
    const pty: PtyHandle = {
      claudeJsonlPath: oldPath,
      cliPid: 98765,
      cliCwd: '/tmp/sanitized-invisible-format-cwd',
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter' || wroteNewTranscript) return;
        wroteNewTranscript = true;
        writeFileSync(newPath, JSON.stringify({
          type: 'user', timestamp: new Date().toISOString(),
          message: { role: 'user', content: recorded },
        }) + '\n');
      }),
    };

    const result = await adapter.writeInput(pty, rawPrompt);
    expect(result).toBeUndefined();
    expect(pty.claudeJsonlPath).toBe(newPath);
  });

  it('writeInput fallback fingerprint search does not match sibling session for short inputs (< 10 chars)', async () => {
    const cwd = '/tmp/sibling-short-nomatch';
    const sidA = '11111111-aaaa-4aaa-8aaa-111111111111';
    const sidB = '22222222-bbbb-4bbb-8bbb-222222222222';
    const pathA = makeJsonlForSession('sibling-short-nomatch', sidA, cwd);
    const pathB = makeJsonlForSession('sibling-short-nomatch', sidB, cwd);

    const shortPrompt = '<user_message>ok</user_message>';

    // Sibling session B recently logged "ok"
    writeFileSync(
      pathB,
      JSON.stringify({
        type: 'user',
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: 'ok' },
      }) + '\n',
    );

    const adapter = createClaudeCodeAdapter('/bin/claude');
    const pty: PtyHandle = {
      claudeJsonlPath: pathA,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn(), // Simulate swallowed Enter -> no write to pathA
    };

    const result = await adapter.writeInput(pty, shortPrompt);

    // Because fingerprint is shorter than CLAUDE_MIN_FALLBACK_FINGERPRINT_LEN (10),
    // it must NOT hijack sibling session B's pathB!
    expect(result).toMatchObject({ submitted: false });
    expect(pty.claudeJsonlPath).toBe(pathA);
  });

  it('writeInput does not false-match sibling session JSONL sharing the same botmux_reminder envelope', async () => {
    const cwd = '/tmp/sibling-jsonl-nomatch';
    const sidA = 'aaaaaaaa-1111-4111-8111-111111111111';
    const sidB = 'bbbbbbbb-2222-4222-8222-222222222222';
    const pathA = makeJsonlForSession('sibling-jsonl-nomatch', sidA, cwd);
    const pathB = makeJsonlForSession('sibling-jsonl-nomatch', sidB, cwd);

    const reminder = '<botmux_reminder>发给你的消息至少 botmux send 回应一次,别沉默;发什么、发几条你自己判断。只有根本不是发给你的消息才让 final 只输出 BOTMUX_NOTHING_TO_SEND</botmux_reminder>';
    const promptA = `${reminder}\n\n<user_message>Session A specific prompt text</user_message>`;
    const promptB = `${reminder}\n\n<user_message>Session B specific prompt text</user_message>`;

    // Sibling session B recently logged its own turn with the same reminder envelope
    writeFileSync(
      pathB,
      JSON.stringify({
        type: 'user',
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: promptB },
      }) + '\n',
    );

    const adapter = createClaudeCodeAdapter('/bin/claude');
    let enterCount = 0;
    const pty: PtyHandle = {
      claudeJsonlPath: pathA,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter') return;
        enterCount++;
        // Enter 1 & 2 are soft-newlines during typing (promptA has 2 newlines).
        // Enter 3 is the initial submit Enter (simulates review barrier / swallowed Enter -> no write to pathA).
        // Enter 4 is retry submit Enter -> Claude logs the submit to pathA.
        if (enterCount >= 4) {
          appendFileSync(
            pathA,
            JSON.stringify({
              type: 'user',
              timestamp: new Date().toISOString(),
              message: { role: 'user', content: promptA },
            }) + '\n',
          );
        }
      }),
    };

    const result = await adapter.writeInput(pty, promptA);

    // It should NOT match pathB on the first submit Enter.
    // It must retry Enter and succeed on pathA on the second submit Enter.
    expect(result).toBeUndefined();
    expect(pty.claudeJsonlPath).toBe(pathA);
    expect(enterCount).toBe(4);
  });
});

describe('genius writeInput submission confirmation', () => {
  function makeGeniusJsonlForSession(sessionId: string, cwd: string): string {
    const projectHash = cwd.replace(/[^A-Za-z0-9-]/g, '-');
    const projectDir = join(homedir(), '.genius', 'projects', projectHash);
    mkdirSync(projectDir, { recursive: true });
    const path = join(projectDir, `${sessionId}.jsonl`);
    writeFileSync(path, '');
    return path;
  }

  it('accepts queue-operation enqueue as a confirmed type-ahead submit', async () => {
    const cwd = '/tmp/genius-queue-submit';
    const sessionId = 'genius-queue-session';
    const transcriptPath = makeGeniusJsonlForSession(sessionId, cwd);
    const adapter = createGeniusAdapter('/bin/genius');
    const pty: PtyHandle = {
      claudeJsonlPath: transcriptPath,
      cliCwd: cwd,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter') return;
        appendFileSync(
          transcriptPath,
          JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: 'queued while busy' }) + '\n',
        );
      }),
    };

    const result = await adapter.writeInput(pty, 'queued while busy');

    expect(result).toBeUndefined();
    expect(pty.sendSpecialKeys).toHaveBeenCalledTimes(1);
  });

  it('does not confirm a queue-operation enqueue for different content', async () => {
    const cwd = '/tmp/genius-queue-mismatch';
    const sessionId = 'genius-queue-mismatch-session';
    const transcriptPath = makeGeniusJsonlForSession(sessionId, cwd);
    const adapter = createGeniusAdapter('/bin/genius');
    let appended = false;
    const pty: PtyHandle = {
      claudeJsonlPath: transcriptPath,
      cliCwd: cwd,
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter' || appended) return;
        appended = true;
        appendFileSync(
          transcriptPath,
          JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: 'another prompt' }) + '\n',
        );
      }),
    };

    const result = await adapter.writeInput(pty, 'queued while busy');

    expect(result).toMatchObject({ submitted: false });
    expect((result as any).recheck()).toBe(false);
    expect(pty.sendSpecialKeys).toHaveBeenCalledTimes(4);
  });
});

describe('codex writeInput submission confirmation', () => {
  it.each(['', 'hello world', MULTILINE, '中文😀\nSession ID: abc-123', 'long '.repeat(500)])('keeps the complete payload in one backend operation: %s', async content => {
    resetCodexHistory();
    const pty = makeTmuxPty();
    expect(await createCodexAdapter('/bin/codex').writeInput(pty, content)).toMatchObject({ submitted: true });
    expect(pty.submitBracketedPaste).toHaveBeenCalledExactlyOnceWith(content);
    expect(pty.pasteText).not.toHaveBeenCalled();
    expect(pty.sendSpecialKeys).not.toHaveBeenCalled();
  });
  it('uses live footer identity for consecutive messages without adding any status command', async () => {
    resetCodexHistory();
    let sid = '01a0ec3d-3751-7882-9b25-49bc90078561';
    const other = '01a0ec3d-3751-7882-9b25-49bc90078562';
    let pasted = '';
    const sendText = vi.fn();
    const keys: string[] = [];
    const pty: PtyHandle = {
      cliPid: 43212, write: vi.fn(), sendText,
      captureCurrentScreen: vi.fn(() => ''),
      captureInputState: () => ({
        viewport: `\n› Ask Codex to do anything\n\n  GPT-6 · Context 79% used · ${sid} ⠋\n  ← for agents · ? for shortcuts`,
        cursor: { x: 2, y: 1 },
      }),
      submitBracketedPaste(text) { keys.push('submit:' + text); appendCodexHistory(text, sid); },
    };
    const adapter = createCodexAdapter('/bin/codex');
    expect(await adapter.writeInput(pty, 'first')).toEqual({ submitted: true, cliSessionId: sid, ownershipProven: true });
    sid = other;
    expect(await adapter.writeInput(pty, 'second')).toEqual({ submitted: true, cliSessionId: other, ownershipProven: true });
    expect(keys).toEqual(['submit:first', 'submit:second']);
    expect(sendText).not.toHaveBeenCalled();
    expect(pty.captureCurrentScreen).not.toHaveBeenCalled();
  });

  it('confirms daemon-backed tmux input against its live footer, rejecting another pane with identical text', async () => {
    resetCodexHistory();
    const sid = '01a0ec3d-3751-7882-9b25-49bc90078561';
    const foreign = '01a0ec3d-3751-7882-9b25-49bc90078562';
    let pasted = '';
    const calls: string[] = [];
    const pty: PtyHandle = {
      cliPid: 43212,
      write() { throw new Error('Unexpected raw write'); },
      captureInputState: () => ({
        viewport: `\n› Ask Codex to do anything\n\n  GPT-6 · Context 79% used · ${sid} ⠋\n  ← for agents · ? for shortcuts`,
        cursor: { x: 2, y: 1 },
      }),
      sendText(text) { calls.push(text); },
      submitBracketedPaste(text) {
        pasted = text; calls.push('submit:' + text);
        appendCodexHistory(pasted, foreign);
        appendCodexHistory(pasted, sid);
      },
      pasteText(text) { pasted = text; calls.push('paste:' + text); },
    };
    const result = await createCodexAdapter('/bin/codex').writeInput(pty, 'hi');
    // The live footer identity is positive ownership evidence.
    expect(result).toEqual({ submitted: true, cliSessionId: sid, ownershipProven: true });
    expect(calls).toEqual(['submit:hi']);
    expect(codexTerminalSessionIsBound(pty, sid)).toBe(true);
    expect(codexTerminalSessionIsBound(pty, foreign)).toBe(false);
  });

  it('submits without a footer ID and confirms the owned history', async () => {
    resetCodexHistory();
    const sid = '01a0ec3d-3751-7882-9b25-49bc90078561';
    const foreign = '01a0ec3d-3751-7882-9b25-49bc90078562';
    const owned = new Set<string>();
    const ownership = vi.spyOn(codexTranscript, 'findCodexRolloutSetByPid').mockReturnValue(owned);
    const pty: PtyHandle = {
      cliPid: 43212,
      write: vi.fn(), pasteText: vi.fn(), sendText: vi.fn(),
      submitBracketedPaste: vi.fn(() => {
        owned.add(sid);
        appendCodexHistory('hi', foreign);
        appendCodexHistory('hi', sid);
      }),
      captureInputState: vi.fn(() => ({
        viewport: '\n» Ask Codex to do anything\n\n  gpt-6-astra ultra · ~/work · Main [default]',
        cursor: { x: 2, y: 1 },
      })),
    };
    try {
      const result = await createCodexAdapter('/bin/codex').writeInput(pty, 'hi');
      expect(result).toEqual({ submitted: true, cliSessionId: sid, ownershipProven: true });
      expect(pty.captureInputState).toHaveBeenCalled();
      expect(pty.write).not.toHaveBeenCalled();
      expect(pty.submitBracketedPaste).toHaveBeenCalledExactlyOnceWith('hi');
      expect(pty.sendText).not.toHaveBeenCalled();
    } finally {
      ownership.mockRestore();
    }
  });

  it('refuses an unavailable terminal snapshot before writing', async () => {
    resetCodexHistory();
    const pasteText = vi.fn();
    const sendText = vi.fn();
    const pty: PtyHandle = {
      cliPid: 43212, write: vi.fn(), pasteText, sendText,
      sendSpecialKeys: vi.fn(() => appendCodexHistory('hi', 'foreign-session')),
      captureCurrentScreen: () => '', captureInputState: () => null,
    };
    const result = await createCodexAdapter('/bin/codex').writeInput(pty, 'hi');
    expect(result).toMatchObject({ submitted: false, failureReason: expect.any(String) });
    expect(sendText).not.toHaveBeenCalled();
    expect(pasteText).not.toHaveBeenCalled();
    expect(pty.sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('buildArgs resumes with the persisted Codex thread id', () => {
    resetCodexHistory();
    const adapter = createCodexAdapter('/bin/codex');

    expect(adapter.buildArgs({
      hideRateLimitModelNudge: true,
      sessionId: 'botmux-session',
      resume: true,
      resumeSessionId: '019dd3e2-f2da-7592-86b5-a43d4cd0772f',
    })).toEqual([
      '-c',
      'shell_environment_policy.set.BOTMUX_SESSION_ID="botmux-session"',
      '-c',
      'check_for_update_on_startup=false',
      '-c',
      'notice.hide_rate_limit_model_nudge=true',
      'resume',
      '--dangerously-bypass-approvals-and-sandbox',
      '--no-alt-screen',
      '019dd3e2-f2da-7592-86b5-a43d4cd0772f',
    ]);
  });

  it('buildArgs does not override Codex resume cwd with -C', () => {
    resetCodexHistory();
    const adapter = createCodexAdapter('/bin/codex');

    expect(adapter.buildArgs({
      hideRateLimitModelNudge: true,
      sessionId: 'botmux-session',
      resume: true,
      resumeSessionId: '019dd3e2-f2da-7592-86b5-a43d4cd0772f',
      workingDir: '/repo/root',
    })).toEqual([
      '-c',
      'shell_environment_policy.set.BOTMUX_SESSION_ID="botmux-session"',
      '-c',
      'check_for_update_on_startup=false',
      '-c',
      'notice.hide_rate_limit_model_nudge=true',
      'resume',
      '--dangerously-bypass-approvals-and-sandbox',
      '--no-alt-screen',
      '019dd3e2-f2da-7592-86b5-a43d4cd0772f',
    ]);
  });

  it('buildArgs falls back to the latest history entry containing the botmux session id', () => {
    resetCodexHistory();
    appendCodexHistory('<session_id>botmux-session</session_id>', 'old-codex-session');
    appendCodexHistory('<session_id>other-session</session_id>', 'other-codex-session');
    appendCodexHistory('<session_id>botmux-session</session_id>', 'new-codex-session');
    const adapter = createCodexAdapter('/bin/codex');

    expect(adapter.buildArgs({ hideRateLimitModelNudge: true, sessionId: 'botmux-session', resume: true })).toEqual([
      '-c',
      'shell_environment_policy.set.BOTMUX_SESSION_ID="botmux-session"',
      '-c',
      'check_for_update_on_startup=false',
      '-c',
      'notice.hide_rate_limit_model_nudge=true',
      'resume',
      '--dangerously-bypass-approvals-and-sandbox',
      '--no-alt-screen',
      'new-codex-session',
    ]);
  });

  it('honors CODEX_HOME for resume fallback and submit confirmation', async () => {
    const prevCodexHome = process.env.CODEX_HOME;
    const customHome = join(homedir(), '.codex-botmux-test-home');
    process.env.CODEX_HOME = customHome;
    try {
      resetCodexHistory();
      appendCodexHistory('<session_id>custom-botmux-session</session_id>', 'custom-codex-session');
      const adapter = createCodexAdapter('/bin/codex');
      expect(adapter.buildArgs({ hideRateLimitModelNudge: true, sessionId: 'custom-botmux-session', resume: true })).toEqual([
        '-c',
        'shell_environment_policy.set.BOTMUX_SESSION_ID="custom-botmux-session"',
        '-c',
        'check_for_update_on_startup=false',
        '-c',
        'notice.hide_rate_limit_model_nudge=true',
        'resume',
        '--dangerously-bypass-approvals-and-sandbox',
        '--no-alt-screen',
        'custom-codex-session',
      ]);

      resetCodexHistory();
      const pty = makeTmuxPty({ codexSessionId: 'custom-submit-session' });
      const result = await adapter.writeInput(pty, MULTILINE);
      expect(result).toEqual({ submitted: true, cliSessionId: 'custom-submit-session' });
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      try { rmSync(customHome, { recursive: true, force: true }); } catch { /* memfs / absent */ }
    }
  });

  it('buildArgs starts fresh when resume has no known Codex thread id', () => {
    resetCodexHistory();
    const adapter = createCodexAdapter('/bin/codex');

    expect(adapter.buildArgs({ hideRateLimitModelNudge: true, sessionId: 'botmux-session', resume: true })).toEqual([
      '--dangerously-bypass-approvals-and-sandbox',
      '--no-alt-screen',
      '-c',
      'shell_environment_policy.set.BOTMUX_SESSION_ID="botmux-session"',
      '-c',
      'check_for_update_on_startup=false',
      '-c',
      'notice.hide_rate_limit_model_nudge=true',
    ]);
  });

  it('buildArgs pins cwd when resume falls back to a fresh Codex session', () => {
    resetCodexHistory();
    const adapter = createCodexAdapter('/bin/codex');

    expect(adapter.buildArgs({
      hideRateLimitModelNudge: true,
      sessionId: 'botmux-session',
      resume: true,
      workingDir: '/repo/root',
    })).toEqual([
      '--dangerously-bypass-approvals-and-sandbox',
      '--no-alt-screen',
      '-c',
      'shell_environment_policy.set.BOTMUX_SESSION_ID="botmux-session"',
      '-c',
      'check_for_update_on_startup=false',
      '-c',
      'notice.hide_rate_limit_model_nudge=true',
      '-c',
      'projects={"/repo/root"={trust_level="trusted"}}',
      '-C',
      '/repo/root',
    ]);
  });

  it('confirms a multiline submit when history.jsonl appends the escaped prompt marker', async () => {
    resetCodexHistory();
    const pty = makeTmuxPty();
    const adapter = createCodexAdapter('/bin/codex');
    const result = await adapter.writeInput(pty, MULTILINE);

    expect(result).toEqual({ submitted: true });
    expect(pty.submitBracketedPaste).toHaveBeenCalledWith(MULTILINE);
    expect(pty.sendText).not.toHaveBeenCalled();
    expect(pty.submitBracketedPaste).toHaveBeenCalledTimes(1);
    expect(pty.sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('returns the Codex thread id recorded by history.jsonl', async () => {
    resetCodexHistory();
    const pty = makeTmuxPty({ codexSessionId: 'codex-thread-1' });
    const adapter = createCodexAdapter('/bin/codex');
    const result = await adapter.writeInput(pty, MULTILINE);

    expect(result).toEqual({ submitted: true, cliSessionId: 'codex-thread-1' });
  });

  it('ignores same-prefix history decoys and returns the exact submitted thread id', async () => {
    resetCodexHistory();
    const content = 'shared-prefix '.repeat(4) + 'actual submitted tail';
    const decoy = content.slice(0, 40) + ' different tail from another codex';
    let submittedText = '';
    const pty: PtyHandle = {
      write: vi.fn(),
      pasteText: vi.fn((text: string) => { submittedText = text; }),
      submitBracketedPaste: vi.fn((text: string) => {
        submittedText = text;
        appendCodexHistory(decoy, 'decoy-thread');
        appendCodexHistory(submittedText, 'actual-thread');
      }),
    };
    const adapter = createCodexAdapter('/bin/codex');
    const result = await adapter.writeInput(pty, content);

    expect(result).toEqual({ submitted: true, cliSessionId: 'actual-thread' });
  });

  it('matches JSON-decoded escaped text from history.jsonl', async () => {
    resetCodexHistory();
    const content = '<user_message>\n包含 <tag> & emoji ✅\n</user_message>';
    let submittedText = '';
    const pty: PtyHandle = {
      write: vi.fn(),
      pasteText: vi.fn((text: string) => { submittedText = text; }),
      submitBracketedPaste: vi.fn((text: string) => {
        submittedText = text;
        const escaped = submittedText
          .replace(/</g, '\\u003c')
          .replace(/>/g, '\\u003e')
          .replace(/&/g, '\\u0026');
        appendFileSync(codexHistoryPath(), `{"session_id":"escaped-thread","text":"${escaped.replace(/\n/g, '\\n')}"}` + '\n');
      }),
    };
    const adapter = createCodexAdapter('/bin/codex');
    const result = await adapter.writeInput(pty, content);

    expect(result).toEqual({ submitted: true, cliSessionId: 'escaped-thread' });
  });

  it('matches history text after CRLF normalization without falling back to prefix-only', async () => {
    resetCodexHistory();
    const content = 'first line\r\nsecond line\r\nthird line';
    let submittedText = '';
    const pty: PtyHandle = {
      write: vi.fn(),
      pasteText: vi.fn((text: string) => { submittedText = text; }),
      submitBracketedPaste: vi.fn((text: string) => {
        submittedText = text;
        appendCodexHistory(submittedText.replace(/\r\n/g, '\n'), 'normalised-thread');
      }),
    };
    const adapter = createCodexAdapter('/bin/codex');
    const result = await adapter.writeInput(pty, content);

    expect(result).toEqual({ submitted: true, cliSessionId: 'normalised-thread' });
  });

  it('only rechecks receipts when history.jsonl never records the prompt', async () => {
    resetCodexHistory();
    const pty = makeTmuxPty({ confirmCodexSubmit: false });
    const adapter = createCodexAdapter('/bin/codex');
    const result = await adapter.writeInput(pty, MULTILINE);

    expect(result).toMatchObject({ submitted: false });
    // Deferred recheck closure surfaces slow-path submits to the worker
    // (cold-start / heavy UserPromptSubmit hook) so they don't false-warn;
    // before any append it must report the submit still missing.
    expect(typeof (result as any)?.recheck).toBe('function');
    expect((result as any).recheck()).toBe(false);
    appendCodexHistory(MULTILINE, 'late-codex-thread');
    expect((result as any).recheck()).toEqual({ submitted: true, cliSessionId: 'late-codex-thread' });
    expect(pty.submitBracketedPaste).toHaveBeenCalledWith(MULTILINE);
    expect(pty.sendText).not.toHaveBeenCalled();
    expect(pty.submitBracketedPaste).toHaveBeenCalledTimes(1);
    expect(pty.sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('does not crash and reports failure when history.jsonl is absent', async () => {
    // Codex has no fresh-install short-wait branch like CoCo. When
    // history.jsonl does not exist at submit time, currentFileSize returns 0
    // and waitForHistoryAppend polls until the budget expires, then
    // surfaces { submitted: false, recheck } — it must NOT
    // throw or silently return undefined (which would let a missing submit
    // look like a confirmed one).
    const { rmSync } = await import('node:fs');
    try { rmSync(codexHistoryPath()); } catch { /* may not exist */ }
    const pty = makeTmuxPty({ confirmCodexSubmit: false });
    const adapter = createCodexAdapter('/bin/codex');
    const result = await adapter.writeInput(pty, MULTILINE);

    expect(result).toMatchObject({ submitted: false });
    expect(typeof (result as any)?.recheck).toBe('function');
    expect((result as any).recheck()).toBe(false);
  });
});

describe('coco writeInput submission confirmation', () => {
  // CoCo's tmux path (post PR #4 / 59afae5): single pasteText with the whole
  // content, then a delayed Enter; if ~/.cache/coco/history.jsonl doesn't
  // append our prefix within the budget, retry Enter up to 3 more times.
  // The mock records the last-pasted text and, on the first Enter (when
  // configured to confirm), writes a coco-shaped history line with that
  // content so the adapter's prefix-match path can succeed.
  function makeCocoPasteTmuxPty(opts?: { confirmCocoSubmit?: boolean; historyTarget?: 'legacy' | 'trae' }) {
    const confirmCocoSubmit = opts?.confirmCocoSubmit ?? true;
    // 'legacy' → ~/.cache/coco/history.jsonl ({content,mode:"user"}); 'trae' →
    // ~/.trae/cli/history.jsonl ({session_id,ts,text}) — the two formats coco's
    // dual-path confirmation must accept.
    const historyTarget = opts?.historyTarget ?? 'legacy';
    let lastPasted = '';
    let submittedOnce = false;
    return {
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter') return;
        if (!confirmCocoSubmit || submittedOnce) return;
        submittedOnce = true;
        if (historyTarget === 'trae') appendTraeHistory(lastPasted);
        else appendCocoHistory(lastPasted);
      }),
      pasteText: vi.fn((text: string) => { lastPasted = text; }),
    } satisfies PtyHandle;
  }

  it('confirms a multiline submit when history.jsonl appends the escaped prompt marker', async () => {
    resetCocoHistory();
    appendCocoHistory('seed prior submit so file exists');
    const adapter = createCocoAdapter('/bin/coco');
    const pty = makeCocoPasteTmuxPty();
    const result = await adapter.writeInput(pty, MULTILINE);

    // Verified history append is authoritative for the worker's bounded
    // structured-turn start lease.
    expect(result).toEqual({ submitted: true });
    // tmux paste-buffer path: single pasteText with the whole content, then
    // exactly one Enter (no retries — the mock confirmed via history.jsonl).
    expect(pty.pasteText).toHaveBeenCalledWith(MULTILINE);
    expect(pty.sendText).not.toHaveBeenCalled();
    const enterCalls = pty.sendSpecialKeys.mock.calls.filter(c => c[0] === 'Enter').length;
    expect(enterCalls).toBe(1);
  });

  it('retries Enter and reports failure when history.jsonl never records the prompt', async () => {
    resetCocoHistory();
    appendCocoHistory('seed prior submit so file exists');
    const adapter = createCocoAdapter('/bin/coco');
    const pty = makeCocoPasteTmuxPty({ confirmCocoSubmit: false });
    const result = await adapter.writeInput(pty, MULTILINE);

    expect(result).toMatchObject({ submitted: false });
    expect(typeof (result as any)?.recheck).toBe('function');
    expect((result as any).recheck()).toBe(false);
    // pasteText called once, then 1 initial submit Enter + 3 retry Enters = 4
    expect(pty.pasteText).toHaveBeenCalledWith(MULTILINE);
    const enterCalls = pty.sendSpecialKeys.mock.calls.filter(c => c[0] === 'Enter').length;
    expect(enterCalls).toBe(4);
  });

  it('matches HTML-escaped angle brackets that Go marshalling emits (regression)', async () => {
    // CoCo's Go encoder turns "<user_message>..." into "<user_message>..."
    // in the on-disk JSON. A naive substring-match against JSON.stringify(content)
    // (what we did before) would miss this — JS's JSON.stringify leaves `<`
    // alone. Adapter must JSON-decode each candidate line and compare strings.
    //
    // We use a custom mock that, on the FINAL submit Enter, appends a
    // Go-shaped line (with literal `<` etc.) rather than the JS-shaped
    // line the default helper writes. The successful-submit assertion then
    // exercises the JSON-decode + startsWith path.
    resetCocoHistory();
    appendCocoHistory('seed prior submit so file exists');

    const angled = '<user_message>\n@CoCo hello\n</user_message>';
    let pendingBackslash = false;
    let submittedOnce = false;
    const pty: PtyHandle = {
      write: vi.fn(),
      sendText: vi.fn((text: string) => { pendingBackslash = (text === '\\'); }),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter') return;
        if (pendingBackslash) { pendingBackslash = false; return; }
        if (submittedOnce) return;
        submittedOnce = true;
        // Mimic Go's encoder: HTML-escape `<` `>` `&`, encode \n as the
        // two-char escape `\n`. This is what we observe in the real
        // ~/.cache/coco/history.jsonl after a CoCo submit.
        const goShaped = `{"content":"\\u003cuser_message\\u003e\\n@CoCo hello\\n\\u003c/user_message\\u003e","mode":"user","timestamp":"2026-05-12T13:56:29Z"}`;
        appendFileSync(COCO_HISTORY_PATH, goShaped + '\n');
      }),
      pasteText: vi.fn(),
    };

    const adapter = createCocoAdapter('/bin/coco');
    const result = await adapter.writeInput(pty, angled);

    // Success path: JSON-decode + startsWith finds the Go-escaped content,
    // so writeInput returns an authoritative submit confirmation.
    expect(result).toEqual({ submitted: true });
  });

  it('skips verification on fresh install with no history.jsonl yet', async () => {
    // No appendCocoHistory call → file doesn't exist in memfs.
    // Adapter should trust the Enter and return undefined rather than
    // false-warning, since brand-new coco installs have no history.jsonl
    // until the first submit lands.
    const { rmSync } = await import('node:fs');
    try { rmSync(COCO_HISTORY_PATH); } catch { /* may not exist */ }
    const adapter = createCocoAdapter('/bin/coco');
    const pty = makeCocoPasteTmuxPty({ confirmCocoSubmit: false });
    const result = await adapter.writeInput(pty, 'hello');
    expect(result).toBeUndefined();
  });

  it('fresh install: returns { submitted: true } when history.jsonl appears with our marker during the short wait', async () => {
    // Fresh-install branch 1: history.jsonl is absent at submit time, but CoCo
    // creates it and appends our marker within the 1.2s short-wait window.
    // Adapter must return authoritative { submitted: true }, not undefined.
    const { rmSync } = await import('node:fs');
    try { rmSync(COCO_HISTORY_PATH); } catch { /* may not exist */ }
    const adapter = createCocoAdapter('/bin/coco');
    // The mock confirms on the first Enter by writing a coco-shaped history
    // line — but the file does not exist yet when baseByte is sampled, so we
    // exercise the fresh-install short-wait path rather than the normal loop.
    const pty = makeCocoPasteTmuxPty({ confirmCocoSubmit: true });
    const result = await adapter.writeInput(pty, MULTILINE);
    expect(result).toEqual({ submitted: true });
  });

  it('fresh install: falls through to retry loop when history.jsonl appears without our marker', async () => {
    // Fresh-install branch 3: history.jsonl is absent at submit time, appears
    // during the short wait, but does NOT contain our marker (e.g. another
    // session's line landed first). Adapter must NOT silently return undefined;
    // it must fall through to the normal retry/failure loop and surface
    // { submitted: false, recheck } so the worker can warn rather than mask a
    // real submit failure on a new install.
    const { rmSync } = await import('node:fs');
    try { rmSync(COCO_HISTORY_PATH); } catch { /* may not exist */ }
    const adapter = createCocoAdapter('/bin/coco');
    let submittedOnce = false;
    const pty: PtyHandle = {
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter') return;
        if (submittedOnce) return;
        submittedOnce = true;
        // File appears, but with an unrelated line — our marker is absent.
        appendCocoHistory('some other session\'s submit, not ours');
      }),
      pasteText: vi.fn(),
    };
    const result = await adapter.writeInput(pty, MULTILINE);
    expect(result).toMatchObject({ submitted: false });
    expect(typeof (result as any)?.recheck).toBe('function');
  });

  it('confirms submit when baseByte lands mid-line (non-atomic history append)', async () => {
    // CoCo/Trae 0.120.32 appends history.jsonl non-atomically, so the file size
    // captured as baseByte can fall in the MIDDLE of the JSONL line that ends up
    // carrying our marker. Reading straight from baseByte yields a mid-line
    // fragment that fails JSON.parse, so the old scanner skipped the marker line
    // and false-warned even though CoCo received and replied. The fix backs up
    // to the line boundary before parsing.
    resetCocoHistory();
    appendCocoHistory('an older complete record');
    const prompt = '<user_message>\n@CoCo midline test\n</user_message>';
    // Simulate CoCo having written only the HEAD of this submit's line (no
    // trailing newline yet) at the moment the adapter samples baseByte.
    const partialHead = '{"content":"\\u003cuser_message\\u003e\\n@CoCo midline test';
    appendFileSync(COCO_HISTORY_PATH, partialHead);
    // baseByte is now mid-line, inside the marker line.

    let completedOnce = false;
    const pty: PtyHandle = {
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter' || completedOnce) return;
        completedOnce = true;
        // CoCo finishes the rest of the SAME line + newline.
        appendFileSync(
          COCO_HISTORY_PATH,
          '\\n\\u003c/user_message\\u003e","mode":"user","timestamp":"2026-05-21T09:00:00Z"}\n',
        );
      }),
      pasteText: vi.fn(),
    };

    const adapter = createCocoAdapter('/bin/coco');
    const result = await adapter.writeInput(pty, prompt);

    // Confirmed → authoritative success, no warning or spurious retry Enters.
    expect(result).toEqual({ submitted: true });
    const enterCalls = (pty.sendSpecialKeys as any).mock.calls.filter((c: string[]) => c[0] === 'Enter').length;
    expect(enterCalls).toBe(1);
  });

  it('does not falsely confirm legacy coco submit when a sibling shares the first 40-char reminder prefix', async () => {
    resetCocoHistory();
    appendCocoHistory('seed prior submit so file exists');
    const sharedPrefix = '<botmux_reminder>需要回复的请求，结束前必须用 botmux send 发结论。</botmux_reminder>\n\n';
    const promptA = `${sharedPrefix}<user_message>\nsession A\n</user_message>`;
    const promptB = `${sharedPrefix}<user_message>\nsession B\n</user_message>`;
    let appendedSibling = false;
    const pty: PtyHandle = {
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key === 'Enter' && !appendedSibling) {
          appendedSibling = true;
          appendCocoHistory(promptB);
        }
      }),
      pasteText: vi.fn(),
    };
    const adapter = createCocoAdapter('/bin/coco');
    const result = await adapter.writeInput(pty, promptA);
    expect(result).toMatchObject({ submitted: false });
  });

  // ── Dual-path submit confirmation (traecli 0.201.5 migration) ────────────
  // traecli 0.201.5 moved the submit log from ~/.cache/coco/history.jsonl
  // ({content,mode:"user"}) to $TRAE_HOME/cli/history.jsonl
  // ({session_id,ts,text}) — the same file the traex adapter polls. Coco runs
  // the same binary, so writeInput must poll BOTH and confirm on either.

  it('confirms a submit when only the new ~/.trae/cli/history.jsonl path records it', async () => {
    // Legacy path exists but holds no marker; the traecli 0.201.5+ path gets
    // the {session_id,ts,text} line. Before the dual-path fix this submit
    // false-warned submit_unconfirmed forever.
    resetCocoHistory();
    appendCocoHistory('seed prior submit so legacy file exists');
    resetTraeHistory();
    const adapter = createCocoAdapter('/bin/coco');
    const pty = makeCocoPasteTmuxPty({ historyTarget: 'trae' });
    const result = await adapter.writeInput(pty, MULTILINE);

    expect(result).toEqual({ submitted: true });
    expect(pty.pasteText).toHaveBeenCalledWith(MULTILINE);
    const enterCalls = pty.sendSpecialKeys.mock.calls.filter(c => c[0] === 'Enter').length;
    expect(enterCalls).toBe(1);
  });

  it('honors TRAE_HOME for the new history path (resolved per submit, not at module load)', async () => {
    // traeHistoryPath() must be evaluated at submit time: TRAE_HOME may be set
    // after the adapter module loaded. Point it at a custom home and confirm
    // the marker is found there (and not under the default ~/.trae).
    const prevTraeHome = process.env.TRAE_HOME;
    const customHome = join(homedir(), '.trae-coco-dual-path-test-home');
    process.env.TRAE_HOME = customHome;
    try {
      resetCocoHistory();
      appendCocoHistory('seed prior submit so legacy file exists');
      const customHistory = join(customHome, 'cli', 'history.jsonl');
      mkdirSync(dirname(customHistory), { recursive: true });
      writeFileSync(customHistory, '');
      let lastPasted = '';
      const pty: PtyHandle = {
        write: vi.fn(),
        sendText: vi.fn(),
        sendSpecialKeys: vi.fn((key: string) => {
          if (key !== 'Enter') return;
          appendFileSync(customHistory, JSON.stringify({ session_id: 'custom-home-session', ts: Date.now(), text: lastPasted }) + '\n');
        }),
        pasteText: vi.fn((text: string) => { lastPasted = text; }),
      };

      const adapter = createCocoAdapter('/bin/coco');
      const result = await adapter.writeInput(pty, MULTILINE);

      expect(result).toEqual({ submitted: true });
    } finally {
      if (prevTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = prevTraeHome;
      try { rmSync(customHome, { recursive: true, force: true }); } catch { /* memfs / absent */ }
    }
  });

  it('fresh install: confirms via the new path when only ~/.trae/cli/history.jsonl appears', async () => {
    // Both logs absent at submit time; CoCo creates ONLY the new-path file
    // with our marker during the fresh-install short wait.
    const { rmSync } = await import('node:fs');
    try { rmSync(COCO_HISTORY_PATH); } catch { /* may not exist */ }
    try { rmSync(TRAE_HISTORY_PATH); } catch { /* may not exist */ }
    const adapter = createCocoAdapter('/bin/coco');
    const pty = makeCocoPasteTmuxPty({ historyTarget: 'trae' });
    const result = await adapter.writeInput(pty, MULTILINE);
    expect(result).toEqual({ submitted: true });
  });

  it('new path uses EXACT text match — a same-prefix decoy line does not confirm', async () => {
    // The legacy path matches a 40-char PREFIX; the new path matches the full
    // text exactly (traexHistoryMatchDelta, shared with traex). A line sharing
    // only the prefix must NOT confirm on the new path.
    resetCocoHistory();
    appendCocoHistory('seed prior submit so legacy file exists');
    resetTraeHistory();
    const content = 'shared-prefix '.repeat(4) + 'actual submitted tail';
    const decoy = content.slice(0, 40) + ' different tail from another pane';
    const pty: PtyHandle = {
      write: vi.fn(),
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter') return;
        appendTraeHistory(decoy, 'decoy-session');
      }),
      pasteText: vi.fn(),
    };

    const adapter = createCocoAdapter('/bin/coco');
    const result = await adapter.writeInput(pty, content);

    expect(result).toMatchObject({ submitted: false });
    expect(typeof (result as any)?.recheck).toBe('function');
    expect((result as any).recheck()).toBe(false);
  });

  it('recheck closure scans both paths — a late append to the NEW path flips it to true', async () => {
    // In-band budget exhausted with neither log holding the marker; the
    // worker's deferred recheck must still spot a slow append on EITHER path.
    resetCocoHistory();
    appendCocoHistory('seed prior submit so legacy file exists');
    resetTraeHistory();
    const adapter = createCocoAdapter('/bin/coco');
    const pty = makeCocoPasteTmuxPty({ confirmCocoSubmit: false });
    const result = await adapter.writeInput(pty, MULTILINE);

    expect(result).toMatchObject({ submitted: false });
    const recheck = (result as any)?.recheck as () => boolean;
    expect(typeof recheck).toBe('function');
    expect(recheck()).toBe(false);
    appendTraeHistory(MULTILINE, 'late-trae-session');
    expect(recheck()).toBe(true);
  });
});
