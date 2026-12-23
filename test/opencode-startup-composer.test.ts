import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { createOpenCodeAdapter } from '../src/adapters/cli/opencode.js';
import type { PtyHandle } from '../src/adapters/cli/types.js';
import { shouldDeferInitialPromptForArgLimit } from '../src/utils/pending-input-queue.js';

// The input box OpenCode 1.19.3 draws on its home screen (captured from tmux).
const HOME_SCREEN = [
  '                                                  ▄',
  '                 █▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█',
  '                 █  █ █  █ █▀▀▀ █  █ █    █  █ █  █ █▀▀▀',
  '                 ▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀',
  '',
  '   ┃',
  '   ┃  Ask anything… "Fix broken tests"',
  '   ┃',
  '   ┃  Build auto · Mock Model Mock LLM',
  '   ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
  '                                         tab agents  ctrl+p commands',
].join('\n');

// The same screen under a theme whose backgroundElement is transparent
// (built-in lucent-orng): OpenCode draws the bottom edge as spaces.
const TRANSPARENT_HOME_SCREEN = HOME_SCREEN.replace(/╹▀+/, '');

/** OpenCode as the adapter sees it through tmux: a blank screen until the input
 *  box is drawn, keystrokes before that are lost, Enter submits the box. */
function fakeOpenCode(screen = HOME_SCREEN) {
  let composerDrawn = false;
  let box = '';
  const received: string[] = [];
  const lost: string[] = [];
  const type = (text: string) => {
    if (composerDrawn) box += text;
    else lost.push(text);
  };
  const pty: PtyHandle = {
    write: type,
    sendText: type,
    pasteText: type,
    sendSpecialKeys: (...keys: string[]) => {
      if (!keys.includes('Enter') || !composerDrawn || !box) return;
      received.push(box);
      box = '';
    },
    captureViewportAsync: vi.fn(async () => (composerDrawn ? screen : '')),
  };
  return {
    pty,
    received,
    lost,
    drawComposer: () => { composerDrawn = true; },
    hideComposer: () => { composerDrawn = false; },
  };
}

function longFirstPrompt(): string {
  const lines = ['<botmux_routing>'];
  while (Buffer.byteLength(lines.join('\n')) < 9_000) lines.push(`路由规则 ${lines.length}：用 botmux send 回复到本话题。`);
  lines.push('</botmux_routing>', 'e2e-opencode 请立刻回复 ACK-e2e-opencode');
  return lines.join('\n');
}

describe('OpenCode first input during startup', () => {
  let dataHome: string;
  beforeEach(() => {
    // No OpenCode DB: writeInput skips the DB submit check and the fake
    // terminal is the only witness of what was submitted.
    dataHome = mkdtempSync(join(tmpdir(), 'opencode-composer-'));
    vi.stubEnv('XDG_DATA_HOME', dataHome);
    vi.stubEnv('BOTMUX_TIME_SCALE', '0.01');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataHome, { recursive: true, force: true });
  });

  it('delivers a first prompt over the launch-argument budget once OpenCode draws its input box', async () => {
    const adapter = createOpenCodeAdapter('/bin/opencode');
    const prompt = longFirstPrompt();
    // Too long for `--prompt`: the worker types it after startup instead.
    expect(shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: adapter.passesInitialPromptViaArgs === true,
      prompt,
      maxInitialPromptArgBytes: adapter.maxInitialPromptArgBytes,
    })).toBe(true);

    const opencode = fakeOpenCode();
    setTimeout(opencode.drawComposer, 100);
    await adapter.writeInput(opencode.pty, prompt);

    expect(opencode.lost).toEqual([]);
    expect(opencode.received).toEqual([prompt]);
  });

  it.each([
    ['default theme', HOME_SCREEN],
    ['transparent theme, no bottom edge', TRANSPARENT_HOME_SCREEN],
  ])('types at once when the input box is already on screen (%s)', async (_theme, screen) => {
    const adapter = createOpenCodeAdapter('/bin/opencode');
    const opencode = fakeOpenCode(screen);
    opencode.drawComposer();

    await adapter.writeInput(opencode.pty, 'hello');

    expect(opencode.pty.captureViewportAsync).toHaveBeenCalledTimes(1);
    expect(opencode.received).toEqual(['hello']);
  });

  it('only waits on the first input: a later message is typed even while the input box is hidden', async () => {
    const adapter = createOpenCodeAdapter('/bin/opencode');
    const opencode = fakeOpenCode();
    opencode.drawComposer();
    await adapter.writeInput(opencode.pty, 'first');
    opencode.hideComposer();
    vi.mocked(opencode.pty.captureViewportAsync!).mockClear();

    await adapter.writeInput(opencode.pty, 'second');

    expect(opencode.pty.captureViewportAsync).not.toHaveBeenCalled();
    expect(opencode.received).toEqual(['first']);
    expect(opencode.lost).toEqual(['second']);
  });

  it('consumes the same first-write check for startup commands and later ordinary input', async () => {
    const adapter = createOpenCodeAdapter('/bin/opencode');
    const terminal = fakeOpenCode();
    terminal.drawComposer();
    await adapter.waitForStartupCommandInput!(terminal.pty, () => true);
    const captures = vi.mocked(terminal.pty.captureViewportAsync!);
    expect(captures).toHaveBeenCalledOnce();
    terminal.hideComposer();
    await adapter.writeInput(terminal.pty, '/another');
    expect(captures).toHaveBeenCalledOnce();
  });

  it('does not poll the viewport when the liveness predicate is already stale', async () => {
    const adapter = createOpenCodeAdapter('/bin/opencode');
    const terminal = fakeOpenCode();

    await adapter.waitForStartupCommandInput!(terminal.pty, () => false);

    expect(terminal.pty.captureViewportAsync).not.toHaveBeenCalled();
  });

  it('stops polling promptly after the liveness predicate turns stale mid-wait', async () => {
    const adapter = createOpenCodeAdapter('/bin/opencode');
    const terminal = fakeOpenCode(); // screen stays blank until the composer is drawn
    let current = true;
    const wait = adapter.waitForStartupCommandInput!(terminal.pty, () => current);
    setTimeout(() => { current = false; }, 20);

    await wait;

    // BOTMUX_TIME_SCALE=0.01 makes the bounded deadline 450ms with ~2.5ms polls;
    // honoring the flipped predicate exits after a handful of captures, while
    // ignoring it would poll until the deadline (~180 captures).
    expect(vi.mocked(terminal.pty.captureViewportAsync!).mock.calls.length).toBeLessThan(20);
  });

  it.each(['generation', 'backend', 'restart', 'close'])('does not type the waiting startup command after a %s change', async change => {
    let release!: () => void;
    const wait = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const write = vi.fn();
    const scope = {
      lastInitConfig: { startupCommands: ['/models'] }, backend: {}, effectiveBackendType: 'tmux',
      isRemoteBackendType: () => false, startupCommandsInProgress: false, startupCommandAckHold: null,
      startupCommandCursor: 0, cliSpawnGeneration: 1, cliRestartInProgress: false, closeRequested: false,
      cliAdapter: { waitForStartupCommandInput: wait }, adapterInputHandle: (be: object) => be,
      sendRawCommandLineWithRecoveryFence: write, log: vi.fn(),
    };
    const running = loadWorkerFunction<() => Promise<boolean>>('runStartupCommands', scope)();
    expect(wait).toHaveBeenCalledOnce();
    if (change === 'generation') scope.cliSpawnGeneration++;
    if (change === 'backend') scope.backend = {};
    if (change === 'restart') scope.cliRestartInProgress = true;
    // Close IPC sets closeRequested and then awaits the session_close_ready ACK
    // (worker.ts close handler); backend/generation/restart flags stay unchanged
    // during that flush window, so the predicate must fence on closeRequested too.
    if (change === 'close') scope.closeRequested = true;
    release();
    expect(await running).toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(scope.startupCommandCursor).toBe(0);
  });

  it('holds the first startup command when the web terminal wire is dirty before the write, then retries once after it clears', async () => {
    // Shape of SubmissionWriteError thrown by the pre-write dirty-wire fence
    // (worker.ts sendRawCommandLineWithRecoveryFence): nothing reached the PTY.
    const dirtyWireError = Object.assign(
      new Error('Web terminal wire is dirty before command write'),
      { name: 'SubmissionWriteError', submissionStarted: false, recoveryFailureReason: 'web_terminal_input_wire_dirty' },
    );
    const write = vi.fn();
    write.mockRejectedValueOnce(dirtyWireError);
    const scope: Record<string, unknown> = {
      lastInitConfig: { startupCommands: ['/models'] },
      backend: {}, effectiveBackendType: 'tmux',
      isRemoteBackendType: () => false,
      startupCommandsInProgress: false, startupCommandAckHold: null,
      startupCommandCursor: 0, cliSpawnGeneration: 1, cliRestartInProgress: false, closeRequested: false,
      cliAdapter: { waitForStartupCommandInput: vi.fn(async () => {}), commandExecutionProbe: () => undefined },
      adapterInputHandle: (be: object) => be,
      sendRawCommandLineWithRecoveryFence: write,
      classifyRawDispatchFailure: () => 'transient',
      log: vi.fn(),
      // Confirmation-path collaborators for the successful re-drive phase.
      ptyOutputGeneration: { snapshot: () => 0 },
      startupCommandExecuted: () => true,
      newStartupCommandConfirmationState: () => ({}),
      answerStartupCommandConfirmation: () => false,
      holdForStartupCommandAck: vi.fn(),
      awaitPtyQuiescence: async () => {},
      revokePromptReadiness: () => {},
      idleDetector: { reset: () => {} },
      delay: async () => {},
      STARTUP_COMMAND_ACK_TIMEOUT_MS: 1000,
      STARTUP_CMD_ACK_POLL_MS: 10,
      STARTUP_CMD_QUIET_MS: 1,
      STARTUP_CMD_CAP_MS: 1,
    };
    const run = loadWorkerFunction<() => Promise<boolean>>('runStartupCommands', scope);

    // Phase 1: the pre-write fence rejects with the transient dirty-wire refusal.
    // The sequence must be held (return false, cursor unchanged, no skip).
    await expect(run()).resolves.toBe(false);
    expect(scope.startupCommandCursor).toBe(0);
    expect(write).toHaveBeenCalledTimes(1);

    // Phase 2: once the wire clears, flushPending re-drives the same spawn and the
    // held first command is written exactly once more and confirmed.
    write.mockResolvedValue(undefined);
    await expect(run()).resolves.toBe(true);
    expect(scope.startupCommandCursor).toBe(1);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(expect.anything(), '/models');
  });

  it('still types after a bounded wait when the input box never shows up', async () => {
    const adapter = createOpenCodeAdapter('/bin/opencode');
    const opencode = fakeOpenCode();

    await adapter.writeInput(opencode.pty, 'hello');

    expect(opencode.lost).toEqual(['hello']);
  });
});
