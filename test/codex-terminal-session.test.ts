import { readFileSync } from 'node:fs';
import { describe, expect, it, vi, afterEach } from 'vitest';
import type { PtyHandle } from '../src/adapters/cli/types.js';
import { strictInputHandle } from '../src/adapters/cli/strict-input-handle.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { findCodexRolloutSetByPid } from '../src/services/codex-transcript.js';
import {
  refreshCodexTerminalSession,
  codexTerminalSessionIsBound,
  bindCodexSessionFromCorrelatedInput,
  codexEmptyComposerFooter,
  codexNativeComposerState,
} from '../src/services/codex-terminal-session.js';

vi.mock('../src/services/codex-transcript.js', () => ({ findCodexRolloutSetByPid: vi.fn() }));

const sid = '01a0ec3d-3751-7882-9b25-49bc90078561';
const other = '01a0ec3d-3751-7882-9b25-49bc90078562';
const idle = '\n› Ask Codex to do anything\n\n  GPT-6 · Context 79% used\n  ← for agents · ? for shortcuts';
const card = (id: string) => `/status\n╭────────────╮\n│ >_ OpenAI Codex (v0.158.0) │\n│ Server: Local background server │\n│ Model: GPT-6 │\n│ Session: ${id} │\n╰────────────╯\n${idle}`;

function terminal(id = sid) {
  let screen = idle;
  const input = id ? `\n› Ask Codex to do anything\n\n  ${id} · GPT-6 · Context 79% used` : idle;
  const sendText = vi.fn();
  const sendSpecialKeys = vi.fn();
  const pty: PtyHandle = {
    cliPid: 43212, write: vi.fn(), sendText, sendSpecialKeys,
    captureCurrentScreen: () => screen,
    captureInputState: () => ({ viewport: input, cursor: { x: 2, y: 1 } }),
  };
  return { pty, sendText, sendSpecialKeys, setScreen: (value: string) => { screen = value; } };
}

afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

describe('Codex 0.174 bordered composer', () => {
  const border = '─'.repeat(160);
  const prompt = '› Ask Codex to do anything';
  const status = '  GPT-6.2-Sol xhigh · ~/project';
  const hints = '  ← for agents · ? for shortcuts             ⚠ 2 warnings · f2 to view';
  const state = (rows: string[], y = 1, x = 2) => ({ viewport: rows.join('\n'), cursor: { x, y } });

  it.each([
    { name: 'status and hints', rows: [status, hints] },
    { name: 'status and warning', rows: [status, '  ⚠ 2 warnings · f2 to view'] },
    { name: 'single status line', rows: [status] },
  ])('recognises the empty composer with paired rules and $name', ({ rows }) => {
    const input = state([border, prompt, border, ...rows]);
    expect(codexNativeComposerState(input)).toBe('empty');
    expect(codexEmptyComposerFooter(input)).toBe(rows.map(row => row.trim()).join('\n'));
  });

  it('also recognises the older borderless composer', () => {
    expect(codexNativeComposerState(state(['', prompt, '', status, hints]))).toBe('empty');
  });

  it.each([
    ['draft with cursor at Home', [border, '› human draft', border, status, hints], 1, 2],
    ['draft with cursor after text', [border, '› human draft', border, status, hints], 1, 13],
    ['multiline draft', [border, prompt, '  continuation of draft', border, status, hints], 2, 8],
    ['additional non-footer content', [border, prompt, border, status, hints, '  extra row'], 1, 2],
    ['unpaired lower rule', ['', prompt, border, status, hints], 1, 2],
    ['mismatched rule widths', [border, prompt, border.slice(1), status, hints], 1, 2],
    ['non-adjacent lower rule', [border, prompt, '', border, status, hints], 1, 2],
    ['model picker', [border, '› 1. Select model', border, status, hints], 1, 2],
  ] as const)('does not admit %s', (_name, rows, y, x) => {
    expect(codexNativeComposerState(state([...rows], y, x))).not.toBe('empty');
  });

  it.each([false, true])('keeps a centered selection dialog authoritative over a bordered backdrop (blank line: %s)', (blankLine) => {
    const gap = blankLine ? [''] : [];
    const input = state([
      'A command needs permission to run',
      '› 1. Yes, proceed (y)',
      '  2. No, tell Codex what to do differently',
      '  Press enter to confirm or esc to cancel',
      ...gap, border, prompt, border, status, hints,
    ], 5 + gap.length);
    expect(codexNativeComposerState(input)).not.toBe('empty');
  });

  it('reads the thread ID from the bordered footer without writing to the terminal', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal();
    t.pty.captureInputState = () => state([border, prompt, border, `  GPT-6 · ${sid}`, hints]);
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'terminal', sessionId: sid });
    expect(t.pty.write).not.toHaveBeenCalled();
  });
});

describe('Codex terminal session identity', () => {
  it('uses the submitted ZMX handle when the worker checks correlated ownership without readable fds', () => {
    // Execute both real worker functions, rather than reimplementing their
    // handle selection here. Replacing the worker's wrapped lookup with the
    // raw backend must fail this test. The fixture never launches ZMX.
    class FakeZmxBackend {
      cliPid = 43212;
      write = vi.fn();
    }
    const backend = new FakeZmxBackend();
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(undefined);
    const scope: Record<string, any> = {
      backend,
      ZmxBackend: FakeZmxBackend,
      strictInputHandle,
      codexTerminalSessionIsBound,
      currentCodexObservedPid: () => scope.backend.cliPid,
      findCodexRolloutSetByPid,
      // No fd ownership is available: this independent fallback refuses the
      // session, so only the real handle-bound receipt can admit it.
      codexHistorySidIsOwned: vi.fn(() => false),
      log: vi.fn(),
    };
    scope.adapterInputHandle = loadWorkerFunction('adapterInputHandle', scope);
    const ownsSession = loadWorkerFunction<(id: string) => boolean>('codexHistorySidOwnedByCurrentPid', scope);
    const submittedHandle = scope.adapterInputHandle(backend);
    expect(bindCodexSessionFromCorrelatedInput(submittedHandle, backend.cliPid, sid)).toBe(true);
    expect(codexTerminalSessionIsBound(backend, sid)).toBe(false);
    expect(ownsSession(sid)).toBe(true);
    expect(ownsSession(other)).toBe(false);

    // An identical PID on another backend is not the submitting instance.
    scope.backend = new FakeZmxBackend();
    expect(ownsSession(sid)).toBe(false);
    scope.backend = backend;
    backend.cliPid += 1;
    expect(ownsSession(sid)).toBe(false);
  });

  it('reports missing footer evidence without writing to the terminal', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal('');
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'unavailable' });
    expect(t.sendText).not.toHaveBeenCalled();
    expect(t.sendSpecialKeys).not.toHaveBeenCalled();
    expect(t.pty.write).not.toHaveBeenCalled();
  });

  it('reads the current thread from the native footer on every refresh without writing /status', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal();
    let current = sid;
    t.pty.captureInputState = () => ({
      viewport: `\n› Ask Codex to do anything\n\n  ${current} · GPT-6 · Context 79% used`,
      cursor: { x: 2, y: 1 },
    });
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'terminal', sessionId: sid });
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'terminal', sessionId: sid });
    current = other;
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'terminal', sessionId: other });
    expect(codexTerminalSessionIsBound(t.pty, sid)).toBe(false);
    expect(codexTerminalSessionIsBound(t.pty, other)).toBe(true);
    expect(t.sendText).not.toHaveBeenCalled();
    expect(t.sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('reads the thread ID behind the Codex 0.154 U+00BB composer marker', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal('');
    t.pty.captureInputState = () => ({
      viewport: `\n» Ask Codex to do anything\n\n  gpt-6-astra ultra · ~/work · ${sid}`,
      cursor: { x: 2, y: 1 },
    });
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'terminal', sessionId: sid });
  });

  it('leaves the 0.154 footer unbound when the thread ID is absent', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal('');
    t.pty.captureInputState = () => ({
      viewport: '\n» Ask Codex to do anything\n\n  gpt-6-astra ultra · ~/work · Main [default]',
      cursor: { x: 2, y: 1 },
    });
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'unavailable' });
  });

  // Two-row layouts reproduced from the Linux 0.158 review captures.
  it.each([
    `  GPT-6-Astra xhigh · /tmp · ${sid}\n  ← for agents · ? for shortcuts`,
    `  GPT-6-Astra xhigh · /tmp · ${sid} ⠋\n  ← for agents · ? for shortcuts`,
    `  ⠙ ${sid} · GPT-6 · ⠋\n  ← for agents · ? for shortcuts`,
    `  /tmp/${other} · ${sid}\n  ← for agents · ? for shortcuts`,
    // A right-aligned `⚠ N warnings · f2 to view` notice is space-padded onto
    // the SAME status segment (no ` · ` between id and warning). Reproduced on
    // codex 0.160 with a live warning present.
    `  GPT-6-Astra xhigh · /tmp · ${sid}                                 ⚠ 1 warning · f2 to view`,
    `  ${sid} ⠋                                  ⚠ 2 warnings · f2 to view`,
    // When hints are hidden the warning can also occupy the second row alone.
    `  GPT-6 · ${sid}\n  ⚠ 1 warning · f2 to view`,
    // Codex degrades the notice by width (warning_notice.rs): compact and
    // minimal shapes share only the `⚠ N` prefix and no longer say "warnings".
    `  GPT-6 · ${sid}\n  ⚠ 3 · f2`,
    `  GPT-6 · ${sid}\n  ⚠ 3 · /warnings`,
    `  GPT-6 · ${sid}\n  ⚠ 3`,
    // Emoji-presentation variant (⚠ + U+FE0F) must not fool the row gate.
    `  GPT-6 · ${sid}\n  ⚠️ 2 warnings · f2 to view`,
    // Hints on the left and the warning on the right of the same second row.
    `  GPT-6 · ${sid}\n  ← for agents · ? for shortcuts                        ⚠ 1 warning · f2 to view`,
  ])('reads the two-row Codex 0.158 footer: %s', async (footer) => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal();
    t.pty.captureInputState = () => ({
      viewport: `Working · esc to interrupt\n› Ask Codex to do anything\n\n${footer}`,
      cursor: { x: 2, y: 1 },
    });
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'terminal', sessionId: sid });
    expect(t.pty.write).not.toHaveBeenCalled();
  });

  it.each([
    `/tmp/${sid} · GPT-6`,
    `project-${sid} · GPT-6`,
    `${sid.slice(0, 20)}… · GPT-6`,
    `${sid} · ${other}`,
    `${sid} · ${sid}`,
    `GPT-6 · Context 79% used`,
    // A non-id suffix may not smuggle a second UUID past the uniqueness gate.
    `${sid} see /tmp/${other}`,
    // The id has to open the segment; a hyphen glued to it is not a boundary.
    `${sid}-x · GPT-6`,
    // A non-word punctuation glued directly after the id is still glued, not a
    // whitespace-delimited status token: file/path/colon suffixes must not bind.
    `${sid}.json · GPT-6`,
    `${sid}/sub · GPT-6`,
    `${sid}:x · GPT-6`,
    `${sid},foo · GPT-6`,
  ])('rejects non-ID or ambiguous segments in the two-row footer: %s', async (footer) => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal();
    t.pty.captureInputState = () => ({
      viewport: `${other}\n› Ask Codex to do anything\n\n  ${footer}\n  ← for agents · ? for shortcuts`,
      cursor: { x: 2, y: 1 },
    });
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'unavailable' });
    expect(codexTerminalSessionIsBound(t.pty, sid)).toBe(false);
  });

  it.each([
    { line: '› draft at Home', x: 2, y: 0 },
    { line: '› draft', x: 7, y: 0 },
    { line: '› first line\n  second line', x: 13, y: 1 },
    { line: '› 1. Update now', x: 2, y: 0 },
  ])('does not bind while the composer contains a draft or picker: %s', async ({ line, x, y }) => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal();
    t.pty.captureInputState = () => ({
      viewport: `${line}\n\n  GPT-6 · ${sid}\n  ← for agents · ? for shortcuts`,
      cursor: { x, y },
    });
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'unavailable' });
  });

  it.each([
    `\n\n\n\n  ${sid}`,
    `\n  ${sid}\n  arbitrary transcript row`,
    `\n  ${sid}\n  ← for agents\n  extra row`,
    `\n  ${sid}\n  ← for agents · ${other}`,
  ])('rejects misplaced, ambiguous, or unrecognized footer rows: %s', async (below) => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal();
    t.pty.captureInputState = () => ({ viewport: `› Ask Codex to do anything\n${below}`, cursor: { x: 2, y: 0 } });
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'unavailable' });
  });

  it('preserves legacy behavior when rollout enumeration is unavailable', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(undefined);
    const t = terminal('');
    t.pty.captureInputState = vi.fn();
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'legacy' });
    expect(t.pty.captureInputState).not.toHaveBeenCalled();
  });

  it('reads a captured macOS inline footer including native agent hints', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal();
    t.pty.captureInputState = () => ({
      viewport: readFileSync(new URL('./fixtures/codex-footer-inline.txt', import.meta.url), 'utf8'),
      cursor: { x: 2, y: 2 },
    });
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'terminal', sessionId: sid });
  });

  it('reads an empty resumed composer with the ID at the end', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal();
    t.pty.captureInputState = () => ({
      viewport: `› \n\n  GPT-6 · ${sid}\n  ? for shortcuts`,
      cursor: { x: 2, y: 0 },
    });
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'terminal', sessionId: sid });
  });

  it('keeps legacy PID ownership without querying the terminal', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set([sid]));
    const t = terminal();
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'legacy' });
    expect(t.sendText).not.toHaveBeenCalled();
  });

  it('reads ANSI-colored thread IDs while a task is running', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal();
    t.pty.captureInputState = () => ({
      viewport: `Working · esc to interrupt\n› Ask Codex to do anything\n\n  \x1b[32m${sid}\x1b[0m · GPT-6 · Context 79% used`,
      cursor: { x: 2, y: 1 },
    });
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'terminal', sessionId: sid });
    expect(t.sendText).not.toHaveBeenCalled();
  });

  it('does not mistake loading mentioned in conversation text for a startup screen', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal();
    t.pty.captureInputState = () => ({
      viewport: `The loading, Queued for capacity, and Resuming session states are documented here.\n› Ask Codex to do anything\n\n  ${sid} · GPT-6 · Context 79% used`,
      cursor: { x: 2, y: 1 },
    });
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'terminal', sessionId: sid });
    expect(t.sendText).not.toHaveBeenCalled();
  });

  it.each(['│ model: loading │', '│ directory: loading │', '• Queued for capacity', '• Resuming session'])('rejects native pending state %s even with a footer', async (row) => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal();
    t.pty.captureInputState = () => ({
      viewport: `${row}\n› Ask Codex to do anything\n\n  ${sid} · GPT-6 · Context 79% used`,
      cursor: { x: 2, y: 1 },
    });
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'unavailable' });
    expect(t.sendText).not.toHaveBeenCalled();
  });

  it('does not infer a thread from transcript UUIDs, truncated IDs, or ambiguous footer segments', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    for (const footer of [
      'GPT-6 · Context 79% used',
      `${sid.slice(0, 20)}… · GPT-6 · Context 79% used`,
      `${sid} · ${other} · GPT-6 · Context 79% used`,
      `project-${sid} · GPT-6 · Context 79% used`,
    ]) {
      const t = terminal();
      t.pty.captureInputState = () => ({
        viewport: `${sid}\n› Ask Codex to do anything\n\n  ${footer}`,
        cursor: { x: 2, y: 1 },
      });
      expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'unavailable' });
      expect(t.sendText).not.toHaveBeenCalled();
      expect(t.sendSpecialKeys).not.toHaveBeenCalled();
      expect(codexTerminalSessionIsBound(t.pty, sid)).toBe(false);
    }
  });

  it('binds the exact pane when its daemon owns the rollout instead of the TUI', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const a = terminal();
    const b = terminal(other);
    expect(await refreshCodexTerminalSession(a.pty)).toEqual({ kind: 'terminal', sessionId: sid });
    expect(await refreshCodexTerminalSession(b.pty)).toEqual({ kind: 'terminal', sessionId: other });
    expect(a.sendText).not.toHaveBeenCalled();
    expect(a.sendSpecialKeys).not.toHaveBeenCalled();
    expect(codexTerminalSessionIsBound(a.pty, sid)).toBe(true);
    expect(codexTerminalSessionIsBound(a.pty, other)).toBe(false);
    expect(codexTerminalSessionIsBound(b.pty, sid)).toBe(false);
  });

  it('never types a query into a draft, picker, busy screen, or unknown screen', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    for (const line of ['› my draft', '› 1. Update now', 'Working · esc to interrupt', '']) {
      const t = terminal();
      t.pty.captureInputState = () => ({ viewport: line, cursor: { x: 2, y: 0 } });
      expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'unavailable' });
      expect(t.sendText).not.toHaveBeenCalled();
    }
  });

  it('invalidates a prior binding before a failed refresh or PID replacement', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal();
    await refreshCodexTerminalSession(t.pty);
    t.pty.cliPid = 123;
    expect(codexTerminalSessionIsBound(t.pty, sid)).toBe(false);
    t.pty.cliPid = 43212;
    t.pty.captureInputState = () => null;
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'unavailable' });
    expect(codexTerminalSessionIsBound(t.pty, sid)).toBe(false);
  });

  it('ignores old status cards in scrollback when the footer ID is missing', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal('');
    t.setScreen(card(other));
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'unavailable' });
    expect(codexTerminalSessionIsBound(t.pty, other)).toBe(false);
    expect(t.sendText).not.toHaveBeenCalled();
    expect(t.sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('reads the footer without requiring terminal write or scrollback capabilities', async () => {
    vi.mocked(findCodexRolloutSetByPid).mockReturnValue(new Set());
    const t = terminal();
    delete t.pty.sendText;
    delete t.pty.sendSpecialKeys;
    delete t.pty.captureCurrentScreen;
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'terminal', sessionId: sid });
    expect(t.pty.write).not.toHaveBeenCalled();
  });

  it('preserves explicitly selected app-server identity without reading the footer', async () => {
    const t = terminal();
    t.pty.expectedCodexSessionId = other;
    t.pty.captureInputState = vi.fn();
    expect(await refreshCodexTerminalSession(t.pty)).toEqual({ kind: 'legacy' });
    expect(t.pty.captureInputState).not.toHaveBeenCalled();
    expect(t.sendText).not.toHaveBeenCalled();
  });

});
