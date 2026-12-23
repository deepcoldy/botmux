import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AtomcodeAcpSession,
  type AtomcodeAcpSessionOptions,
  type AtomcodeAcpTurnOptions,
  CANCEL_GRACE_TIMEOUT_MS,
  createAtomcodeFrameReader,
  parseAtomcodeIdleTimeout,
} from '../src/services/atomcode-acp.js';
import {
  bridgeAtomcodeForm,
  bridgeAtomcodePermission,
} from '../src/services/atomcode-user-input.js';

const fixtureScript = resolve('test/fixtures/fake-atomcode-acp.mjs');
const tempDirs: string[] = [];

function createFixture(extraEnv: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-acp-'));
  tempDirs.push(root);
  const logFile = join(root, 'acp.log');
  const bin = join(root, 'atomcode');
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixtureScript)} "$@"\n`);
  chmodSync(bin, 0o755);
  return {
    root,
    bin,
    logFile,
    env: { ...process.env, ATOMCODE_TEST_LOG: logFile, ...extraEnv },
    readLog: () => {
      try {
        return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      } catch {
        return [];
      }
    },
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isSpawnGone(spawnEntry: { pid: number; ppid?: number } | undefined): boolean {
  if (!spawnEntry?.pid) return false;
  if (isPidAlive(spawnEntry.pid)) return false;
  // spawnOwnedModelProcess wraps the native CLI in an OWNER_GUARD shell (ppid);
  // wait until that wrapper exits too so the OS child process has actually closed.
  if (spawnEntry.ppid && spawnEntry.ppid !== process.pid && isPidAlive(spawnEntry.ppid)) {
    return false;
  }
  return true;
}

async function runSingleTurn(
  opts: AtomcodeAcpSessionOptions & AtomcodeAcpTurnOptions,
  signal: AbortSignal,
) {
  const session = new AtomcodeAcpSession({
    executable: opts.executable,
    cwd: opts.cwd,
    env: opts.env,
    nativeSessionId: opts.nativeSessionId,
    model: opts.model,
    effort: opts.effort,
    permission: opts.permission,
    idleTimeoutMs: 0,
    onSession: opts.onSession,
    onStdinWrite: opts.onStdinWrite,
  });
  try {
    return await session.runTurn({
      content: opts.content,
      onUpdate: opts.onUpdate,
      onUserInput: opts.onUserInput,
      onInteractionPending: opts.onInteractionPending,
    }, signal);
  } finally {
    await session.close(false);
  }
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for expected ACP state');
    await new Promise(r => setTimeout(r, 15));
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('createAtomcodeFrameReader', () => {
  it('reassembles UTF-8 characters split across chunks and discards oversized frames until newline', () => {
    const lines: string[] = [];
    const read = createAtomcodeFrameReader(line => { lines.push(line); });
    const raw = Buffer.from('{"text":"你好世界"}\n', 'utf8');
    read(raw.subarray(0, 11));
    read(raw.subarray(11));
    expect(lines).toEqual(['{"text":"你好世界"}']);

    const recovered: string[] = [];
    const bounded = createAtomcodeFrameReader(line => { recovered.push(line); }, 16);
    expect(() => bounded(Buffer.from('a'.repeat(20)))).toThrow(/atomcode_acp_frame_limit/);
    // Remainder of oversized line up to newline must be discarded without corrupting the next frame.
    bounded(Buffer.from('bbbbbbbb\n{"after":1}\n'));
    expect(recovered).toEqual(['{"after":1}']);

    expect(() => createAtomcodeFrameReader(() => {}, 0)).toThrow(/invalid_atomcode_max_frame_bytes/);
  });
});

describe('parseAtomcodeIdleTimeout', () => {
  it('accepts omitted default, zero, and positive integers while rejecting invalid values', () => {
    expect(parseAtomcodeIdleTimeout(undefined)).toBeGreaterThan(0);
    expect(parseAtomcodeIdleTimeout('0')).toBe(0);
    expect(parseAtomcodeIdleTimeout('15000')).toBe(15_000);
    expect(() => parseAtomcodeIdleTimeout('')).toThrow();
    expect(() => parseAtomcodeIdleTimeout('-1')).toThrow();
    expect(() => parseAtomcodeIdleTimeout('1.5')).toThrow();
    expect(() => parseAtomcodeIdleTimeout('abc')).toThrow();
    expect(() => parseAtomcodeIdleTimeout('2147483648')).toThrow();
  });
});

describe('AtomcodeAcpSession single-turn mode', () => {
  it('starts a new session, applies model/effort/mode options, and closes cleanly', async () => {
    const f = createFixture();
    const sessions: string[] = [];
    const result = await runSingleTurn({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      content: 'hello',
      model: 'codingplan/glm-5',
      effort: 'high',
      permission: 'full',
      onSession: sid => sessions.push(sid),
      onUserInput: async () => ({}),
    }, new AbortController().signal);

    expect(result).toEqual({
      sessionId: 'acp-fixture-session-1',
      content: 'echo:hello|mode=bypass|model=codingplan/glm-5|effort=high',
    });
    expect(sessions).toEqual(['acp-fixture-session-1']);
    const entries = f.readLog();
    expect(entries[0].args).toEqual(['--no-telemetry', '--dangerously-skip-permissions', 'acp']);
    expect(entries.some(e => e.message?.method === 'session/close')).toBe(true);
  });

  it('resumes an existing session and ignores pre-prompt replay updates', async () => {
    const f = createFixture();
    const result = await runSingleTurn({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      content: '/compact',
      nativeSessionId: 'acp-existing-123',
      permission: 'smart',
      onUserInput: async () => ({}),
    }, new AbortController().signal);

    expect(result.sessionId).toBe('acp-existing-123');
    expect(result.content).toContain('compact requested');
    const entries = f.readLog();
    expect(entries[0].args).toEqual(['--no-telemetry', 'acp']);
    expect(entries.some(e => e.message?.method === 'session/resume' && e.message.params.sessionId === 'acp-existing-123')).toBe(true);
  });

  it('retains only the final assistant message block across tool calls and messageId changes', async () => {
    const f = createFixture();
    const updates: string[] = [];
    const result = await runSingleTurn({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      content: 'multi-round',
      permission: 'full',
      onUpdate: u => updates.push(u.sessionUpdate),
      onUserInput: async () => ({}),
    }, new AbortController().signal);

    expect(result.content).toBe('final answer');
    expect(updates).toContain('tool_call');
  });

  it('bridges elicitation/create and session/request_permission while toggling onInteractionPending', async () => {
    const f = createFixture();
    const pendingTransitions: boolean[] = [];
    const formResult = await runSingleTurn({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      content: 'ask-form',
      permission: 'smart',
      onInteractionPending: w => pendingTransitions.push(w),
      onUserInput: async (method) => {
        expect(method).toBe('elicitation/create');
        return { action: 'accept', content: { answer: 'B' } };
      },
    }, new AbortController().signal);
    expect(formResult.content).toBe('form:{"action":"accept","content":{"answer":"B"}}');
    expect(pendingTransitions).toEqual([true, false]);

    const permResult = await runSingleTurn({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      content: 'ask-permission',
      permission: 'smart',
      onUserInput: async (method) => {
        expect(method).toBe('session/request_permission');
        return { outcome: { outcome: 'selected', optionId: 'allow_once' } };
      },
    }, new AbortController().signal);
    expect(permResult.content).toBe('perm:{"outcome":{"outcome":"selected","optionId":"allow_once"}}');
  });

  it('fails closed on unavailable model, unsupported protocol version, refusal, and abort', async () => {
    const f = createFixture();
    await expect(runSingleTurn({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      content: 'hello',
      model: 'missing-model',
      permission: 'full',
      onUserInput: async () => ({}),
    }, new AbortController().signal)).rejects.toThrow(/不支持配置 model=missing-model/);

    const fVer = createFixture({ ATOMCODE_ACP_SCENARIO: 'version' });
    await expect(runSingleTurn({
      executable: fVer.bin,
      cwd: fVer.root,
      env: fVer.env,
      content: 'hello',
      permission: 'full',
      onUserInput: async () => ({}),
    }, new AbortController().signal)).rejects.toThrow(/atomcode_acp_version_unsupported/);

    await expect(runSingleTurn({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      content: 'refusal',
      permission: 'full',
      onUserInput: async () => ({}),
    }, new AbortController().signal)).rejects.toThrow(/refusal/);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 80);
    await expect(runSingleTurn({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      content: 'hang',
      permission: 'full',
      onUserInput: async () => ({}),
    }, controller.signal)).rejects.toThrow(/aborted/);
  });

  it('replies -32601 to unsupported client methods without breaking the turn', async () => {
    const f = createFixture();
    const result = await runSingleTurn({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      content: 'unknown-client-method',
      permission: 'full',
      onUserInput: async () => ({}),
    }, new AbortController().signal);
    expect(result.content).toBe('unsupported:-32601');
  });

  it('accepts a decoded 8 MB reply whose NDJSON frame exceeds 8 MB via envelope and escaping', async () => {
    const f = createFixture();
    const ascii = await runSingleTurn({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      content: 'big-ascii-8m',
      permission: 'full',
      onUserInput: async () => ({}),
    }, new AbortController().signal);
    expect(Buffer.byteLength(ascii.content)).toBe(8_000_000);

    const quoted = await runSingleTurn({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      content: 'big-quotes-4m',
      permission: 'full',
      onUserInput: async () => ({}),
    }, new AbortController().signal);
    expect(quoted.content).toBe('"'.repeat(4_000_000));

    // Six-byte control-char escaping: only 2.8 MB decoded but ~16.8 MB on the
    // wire. Must stay within the frame cap derived from the 6x content ratio.
    const nul = await runSingleTurn({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      content: 'big-nul-2m8',
      permission: 'full',
      onUserInput: async () => ({}),
    }, new AbortController().signal);
    expect(Buffer.byteLength(nul.content)).toBe(2_800_000);
  });

  it('still rejects decoded content past the 8 MB cap and wire frames past the line cap', async () => {
    const f = createFixture();
    await expect(runSingleTurn({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      content: 'over-content',
      permission: 'full',
      onUserInput: async () => ({}),
    }, new AbortController().signal)).rejects.toThrow(/atomcode_acp_content_limit/);

    await expect(runSingleTurn({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      content: 'oversized-frame',
      permission: 'full',
      onUserInput: async () => ({}),
    }, new AbortController().signal)).rejects.toThrow(/atomcode_acp_frame_limit/);
  });
});

describe('AtomcodeAcpSession persistent lifecycle', () => {
  it('reuses one warm ACP process across consecutive turns including interactive prompts without state leakage', async () => {
    const f = createFixture();
    const sessions: string[] = [];
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      model: 'codingplan/glm-5',
      effort: 'high',
      permission: 'smart',
      idleTimeoutMs: 30_000,
      onSession: sid => sessions.push(sid),
    });

    let firstSpawn: { pid: number; ppid?: number } | undefined;
    try {
      const r1 = await session.runTurn({
        content: 'multi-round',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(r1).toEqual({ sessionId: 'acp-fixture-session-1', content: 'final answer' });
      firstSpawn = f.readLog().find(e => Array.isArray(e.args));
      expect(isPidAlive(firstSpawn!.pid)).toBe(true);

      const pendingTransitions: boolean[] = [];
      const r2 = await session.runTurn({
        content: 'ask-form',
        onInteractionPending: w => pendingTransitions.push(w),
        onUserInput: async () => ({ action: 'accept', content: { answer: 'A' } }),
      }, new AbortController().signal);
      expect(r2.content).toBe('form:{"action":"accept","content":{"answer":"A"}}');
      expect(pendingTransitions).toEqual([true, false]);

      const r3 = await session.runTurn({
        content: 'third-turn',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(r3.content).toBe('echo:third-turn|mode=build|model=codingplan/glm-5|effort=high');
      expect(sessions).toEqual(['acp-fixture-session-1']);
    } finally {
      await session.close();
    }

    expect(isSpawnGone(firstSpawn)).toBe(true);
    const entries = f.readLog();
    const spawns = entries.filter(e => Array.isArray(e.args));
    expect(spawns).toHaveLength(1);
    expect(entries.filter(e => e.message?.method === 'initialize')).toHaveLength(1);
    expect(entries.filter(e => e.message?.method === 'session/new')).toHaveLength(1);
    expect(entries.filter(e => e.message?.method === 'session/resume')).toHaveLength(0);
    expect(entries.filter(e => e.message?.method === 'session/prompt')).toHaveLength(3);
    expect(entries.filter(e => e.message?.method === 'session/close')).toHaveLength(1);
  });

  it('releases the idle ACP process and session lease after idleTimeoutMs and resumes cleanly on the next turn', async () => {
    const f = createFixture();
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'full',
      idleTimeoutMs: 100,
    });

    try {
      const r1 = await session.runTurn({
        content: 'before-idle',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(r1.sessionId).toBe('acp-fixture-session-1');
      const firstSpawn = f.readLog().find(e => Array.isArray(e.args));

      await waitFor(() => f.readLog().some(e => e.event === 'close_done') && isSpawnGone(firstSpawn));

      const r2 = await session.runTurn({
        content: 'after-idle',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(r2.sessionId).toBe('acp-fixture-session-1');
      expect(r2.content).toContain('echo:after-idle');
    } finally {
      await session.close();
    }

    const entries = f.readLog();
    const spawns = entries.filter(e => Array.isArray(e.args));
    expect(spawns).toHaveLength(2);
    expect(spawns[0].pid).not.toBe(spawns[1].pid);
    expect(entries.some(e => e.message?.method === 'session/resume' && e.message.params.sessionId === 'acp-fixture-session-1')).toBe(true);
  });

  it('serializes a new turn behind an in-flight idle session/close so lease release completes before respawn', async () => {
    const f = createFixture({ ATOMCODE_ACP_CLOSE_DELAY_MS: '400' });
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'full',
      idleTimeoutMs: 60,
    });

    try {
      await session.runTurn({
        content: 'turn-1',
        onUserInput: async () => ({}),
      }, new AbortController().signal);

      // Wait until the idle close request has actually reached process #1, while
      // process #1 is still delaying its close_done response (holding the lease).
      await waitFor(() => f.readLog().some(e => e.message?.method === 'session/close'));
      expect(f.readLog().some(e => e.event === 'close_done')).toBe(false);

      const r2 = await session.runTurn({
        content: 'turn-2-during-close',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(r2.content).toContain('echo:turn-2-during-close');
    } finally {
      await session.close();
    }

    const entries = f.readLog();
    const spawns = entries
      .map((entry, idx) => ({ entry, idx }))
      .filter(({ entry }) => Array.isArray(entry.args));
    expect(spawns).toHaveLength(2);
    const firstCloseDoneIdx = entries.findIndex(e => e.event === 'close_done' && e.pid === spawns[0].entry.pid);
    expect(firstCloseDoneIdx).toBeGreaterThan(-1);
    expect(firstCloseDoneIdx).toBeLessThan(spawns[1].idx);
  });

  it('recovers via session/resume after mid-turn crash, invalid protocol frame, or unresponsive cancel while keeping warm connection on cooperative cancel', async () => {
    const f = createFixture();
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });

    try {
      const r1 = await session.runTurn({
        content: 'seed',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(r1.sessionId).toBe('acp-fixture-session-1');

      await expect(session.runTurn({
        content: 'crash',
        onUserInput: async () => ({}),
      }, new AbortController().signal)).rejects.toThrow(/atomcode_acp_process_exited/);

      const rAfterCrash = await session.runTurn({
        content: 'after-crash',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(rAfterCrash).toEqual({
        sessionId: 'acp-fixture-session-1',
        content: 'echo:after-crash|mode=bypass|model=demo-default|effort=off',
      });

      await expect(session.runTurn({
        content: 'invalid-json',
        onUserInput: async () => ({}),
      }, new AbortController().signal)).rejects.toThrow();

      const rAfterBadJson = await session.runTurn({
        content: 'after-bad-json',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(rAfterBadJson.content).toContain('echo:after-bad-json');

      // Cooperative cancel (hang -> stopReason: 'cancelled') preserves the warm connection (no respawn).
      const abortController = new AbortController();
      setTimeout(() => abortController.abort(), 60);
      await expect(session.runTurn({
        content: 'hang',
        onUserInput: async () => ({}),
      }, abortController.signal)).rejects.toThrow(/aborted/);

      const rAfterAbort = await session.runTurn({
        content: 'after-abort',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(rAfterAbort.content).toContain('echo:after-abort');

      // Unresponsive cancel (ignores session/cancel) hits CANCEL_GRACE_TIMEOUT_MS, tears down, and resumes cleanly.
      const stuckController = new AbortController();
      setTimeout(() => stuckController.abort(), 60);
      await expect(session.runTurn({
        content: 'hang-unresponsive',
        onUserInput: async () => ({}),
      }, stuckController.signal)).rejects.toThrow(/aborted/);

      const rAfterStuck = await session.runTurn({
        content: 'after-stuck-cancel',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(rAfterStuck.content).toContain('echo:after-stuck-cancel');
    } finally {
      await session.close();
    }

    const entries = f.readLog();
    const spawns = entries.filter(e => Array.isArray(e.args));
    expect(spawns).toHaveLength(4);
    expect(entries.filter(e => e.message?.method === 'session/resume')).toHaveLength(3);
  });

  it('detaches cleanly on idle child exit, idle garbage frame, or unsolicited idle request and resumes on next turn', async () => {
    for (const trigger of ['idle-exit-after-turn', 'idle-garbage-after-turn', 'idle-request-after-turn'] as const) {
      const f = createFixture();
      const session = new AtomcodeAcpSession({
        executable: f.bin,
        cwd: f.root,
        env: f.env,
        permission: 'full',
        idleTimeoutMs: 30_000,
      });

      try {
        const r1 = await session.runTurn({
          content: trigger,
          onUserInput: async () => ({}),
        }, new AbortController().signal);
        expect(r1.sessionId).toBe('acp-fixture-session-1');
        const firstSpawn = f.readLog().find(e => Array.isArray(e.args));

        await waitFor(() => isSpawnGone(firstSpawn));

        const r2 = await session.runTurn({
          content: `recovered-${trigger}`,
          onUserInput: async () => ({}),
        }, new AbortController().signal);
        expect(r2.content).toContain(`echo:recovered-${trigger}`);
      } finally {
        await session.close();
      }

      const entries = f.readLog();
      expect(entries.filter(e => Array.isArray(e.args))).toHaveLength(2);
      expect(entries.filter(e => e.message?.method === 'session/resume')).toHaveLength(1);
    }
  });

  it('aborts an in-flight open() on close(), escalates slow idle close on close(false), and resets interaction state synchronously', async () => {
    // 1. close() during delayed initialize must abort open() promptly and never run session/prompt.
    const fInit = createFixture({ ATOMCODE_ACP_INIT_DELAY_MS: '5000' });
    const sInit = new AtomcodeAcpSession({
      executable: fInit.bin,
      cwd: fInit.root,
      env: fInit.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    const turnDuringInit = sInit.runTurn({
      content: 'should-not-run',
      onUserInput: async () => ({}),
    }, new AbortController().signal);
    await waitFor(() => fInit.readLog().some(e => e.message?.method === 'initialize'));
    const tInit = Date.now();
    await sInit.close(false);
    await expect(turnDuringInit).rejects.toThrow(/aborted|closed/);
    expect(Date.now() - tInit).toBeLessThan(3_000);
    expect(fInit.readLog().some(e => e.message?.method === 'session/prompt')).toBe(false);

    // 2. close(false) must escalate an in-flight slow idle session/close immediately.
    const fClose = createFixture({ ATOMCODE_ACP_CLOSE_DELAY_MS: '5000' });
    const sClose = new AtomcodeAcpSession({
      executable: fClose.bin,
      cwd: fClose.root,
      env: fClose.env,
      permission: 'full',
      idleTimeoutMs: 50,
    });
    await sClose.runTurn({ content: 'hello', onUserInput: async () => ({}) }, new AbortController().signal);
    await waitFor(() => fClose.readLog().some(e => e.message?.method === 'session/close'));
    const t0 = Date.now();
    await sClose.close(false);
    expect(Date.now() - t0).toBeLessThan(3_000);

    // 3. close(true) during an active onUserInput wait must unblock immediately without waiting for session/close timeout,
    //    and onInteractionPending(false) must fire synchronously before runTurn() rejects.
    const fAsk = createFixture();
    const sAsk = new AtomcodeAcpSession({
      executable: fAsk.bin,
      cwd: fAsk.root,
      env: fAsk.env,
      permission: 'smart',
      idleTimeoutMs: 30_000,
    });
    let waiting = false;
    let inputAborted = false;
    let releaseLateInput!: () => void;
    const lateInput = new Promise<void>(resolve => { releaseLateInput = resolve; });
    const askTurn = sAsk.runTurn({
      content: 'ask-form',
      onInteractionPending: w => { waiting = w; },
      onUserInput: async (_method, _params, signal) => {
        signal.addEventListener('abort', () => { inputAborted = true; }, { once: true });
        await lateInput;
        return { action: 'accept', content: { answer: 'A' } };
      },
    }, new AbortController().signal);
    await waitFor(() => waiting);
    const tAsk = Date.now();
    await sAsk.close(true);
    await expect(askTurn).rejects.toThrow();
    // Must settle via the cooperative cancel reply before the 1500ms grace teardown.
    expect(Date.now() - tAsk).toBeLessThan(CANCEL_GRACE_TIMEOUT_MS);
    expect(inputAborted).toBe(true);
    expect(waiting).toBe(false);
    await waitFor(() =>
      fAsk.readLog().some(e => e.event === 'interaction_cancelled' && e.id === 'form-1')
      && fAsk.readLog().some(e => e.event === 'cancel_received'),
    );
    expect(fAsk.readLog().some(e => e.event === 'interaction_cancelled' && e.id === 'form-1')).toBe(true);
    expect(fAsk.readLog().filter(e => e.event === 'cancel_received')).toHaveLength(1);
    // Deterministic proof the prompt was settled with stopReason:'cancelled',
    // not by the parent's grace-timeout forced teardown.
    await waitFor(() => fAsk.readLog().some(e => e.event === 'prompt_cancel_reply'));
    expect(fAsk.readLog().filter(e => e.event === 'prompt_cancel_reply')).toHaveLength(1);
    releaseLateInput();

    // 4. Negative idleTimeoutMs is rejected fail-closed.
    expect(() => new AtomcodeAcpSession({
      executable: fAsk.bin,
      cwd: fAsk.root,
      env: fAsk.env,
      permission: 'full',
      idleTimeoutMs: -5,
    })).toThrow(/invalid_atomcode_idle_timeout/);
  });

  it('delivers session/cancel cooperatively on abort before tearing down the process', async () => {
    const f = createFixture();
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    const controller = new AbortController();
    const turn = session.runTurn({
      content: 'hang',
      onUserInput: async () => ({}),
    }, controller.signal);
    await waitFor(() => f.readLog().some(e => e.message?.method === 'session/prompt'));
    controller.abort();
    await expect(turn).rejects.toThrow(/aborted/);
    await waitFor(() => f.readLog().some(e => e.event === 'cancel_received'));
    expect(f.readLog().some(e => e.event === 'cancel_received')).toBe(true);
    await waitFor(() => f.readLog().some(e => e.event === 'prompt_cancel_reply'));
    expect(f.readLog().filter(e => e.event === 'prompt_cancel_reply')).toHaveLength(1);
    await session.close();
  });

  it('retries session/resume on the same ACP process until a busy lease releases, fails fast on non-lease errors, and honors abort', async () => {
    // 1. Exclusive lease held across several fixed-interval retries, then released -> one spawn and success.
    const fBusy = createFixture();
    const leaseFile = join(fBusy.root, 'session.lease');
    writeFileSync(leaseFile, 'held');
    const releaseTimer = setTimeout(() => { try { unlinkSync(leaseFile); } catch { /* ignore */ } }, 1_600);
    const sBusy = new AtomcodeAcpSession({
      executable: fBusy.bin,
      cwd: fBusy.root,
      env: { ...fBusy.env, ATOMCODE_ACP_LEASE_FILE: leaseFile },
      nativeSessionId: 'acp-fixture-session-1',
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    try {
      const result = await sBusy.runTurn({
        content: 'after-lease-release',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(result).toEqual({
        sessionId: 'acp-fixture-session-1',
        content: 'echo:after-lease-release|mode=bypass|model=demo-default|effort=off',
      });
    } finally {
      clearTimeout(releaseTimer);
      await sBusy.close();
    }
    const busyEntries = fBusy.readLog();
    expect(busyEntries.filter(e => Array.isArray(e.args))).toHaveLength(1);
    expect(busyEntries.some(e => e.event === 'resume_lease_busy')).toBe(true);
    expect(busyEntries.filter(e => e.message?.method === 'session/resume').length).toBeGreaterThanOrEqual(2);
    const resumeTimes = busyEntries
      .filter(e => e.message?.method === 'session/resume')
      .map(e => e.at);
    expect(resumeTimes.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < resumeTimes.length; i++) {
      expect(resumeTimes[i] - resumeTimes[i - 1]).toBeGreaterThanOrEqual(400);
    }

    // 2. Non-lease RPC errors (e.g. unknown session) must fail immediately without retrying.
    const fUnknown = createFixture({ ATOMCODE_ACP_SCENARIO: 'unknown-session' });
    await expect(runSingleTurn({
      executable: fUnknown.bin,
      cwd: fUnknown.root,
      env: fUnknown.env,
      nativeSessionId: 'acp-missing',
      content: 'hello',
      permission: 'full',
      onUserInput: async () => ({}),
    }, new AbortController().signal)).rejects.toThrow(/unknown session/);
    expect(fUnknown.readLog().filter(e => e.message?.method === 'session/resume')).toHaveLength(1);

    const fWrongCode = createFixture({ ATOMCODE_ACP_RESUME_CONFLICT_CODE: '-32000' });
    const wrongCodeLease = join(fWrongCode.root, 'wrong-code.lease');
    writeFileSync(wrongCodeLease, 'held');
    await expect(runSingleTurn({
      executable: fWrongCode.bin,
      cwd: fWrongCode.root,
      env: { ...fWrongCode.env, ATOMCODE_ACP_LEASE_FILE: wrongCodeLease },
      nativeSessionId: 'acp-wrong-code',
      content: 'hello',
      permission: 'full',
      onUserInput: async () => ({}),
    }, new AbortController().signal)).rejects.toThrow(/session is active in another atomcode process/);
    expect(fWrongCode.readLog().filter(e => e.message?.method === 'session/resume')).toHaveLength(1);

    // 3. Caller abort during lease retry backoff unblocks immediately instead of waiting out the full budget.
    const fAbort = createFixture();
    const stuckLease = join(fAbort.root, 'stuck.lease');
    writeFileSync(stuckLease, 'held-forever');
    const sAbort = new AtomcodeAcpSession({
      executable: fAbort.bin,
      cwd: fAbort.root,
      env: { ...fAbort.env, ATOMCODE_ACP_LEASE_FILE: stuckLease },
      nativeSessionId: 'acp-fixture-session-1',
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    const controller = new AbortController();
    const abortTurn = sAbort.runTurn({
      content: 'should-abort',
      onUserInput: async () => ({}),
    }, controller.signal);
    await waitFor(() => fAbort.readLog().some(e => e.event === 'resume_lease_busy'));
    const abortedAt = Date.now();
    controller.abort();
    await expect(abortTurn).rejects.toThrow(/aborted/);
    expect(Date.now() - abortedAt).toBeLessThan(3_000);
    await sAbort.close(false);

    // 4. Subprocess crash during lease-wait backoff must surface atomcode_acp_process_exited (not aborted).
    const fCrashWait = createFixture({ ATOMCODE_ACP_SCENARIO: 'crash-during-lease-wait' });
    await expect(runSingleTurn({
      executable: fCrashWait.bin,
      cwd: fCrashWait.root,
      env: fCrashWait.env,
      nativeSessionId: 'acp-fixture-session-1',
      content: 'hello',
      permission: 'full',
      onUserInput: async () => ({}),
    }, new AbortController().signal)).rejects.toThrow(/atomcode_acp_process_exited/);
  });

  it('applies the same lease wait to the session/load fallback', async () => {
    const f = createFixture({ ATOMCODE_ACP_SCENARIO: 'load' });
    const leaseFile = join(f.root, 'load.lease');
    writeFileSync(leaseFile, 'held');
    const releaseTimer = setTimeout(() => { try { unlinkSync(leaseFile); } catch { /* ignore */ } }, 1_100);
    try {
      const result = await runSingleTurn({
        executable: f.bin,
        cwd: f.root,
        env: { ...f.env, ATOMCODE_ACP_LEASE_FILE: leaseFile },
        nativeSessionId: 'acp-load-lease',
        content: 'hello',
        permission: 'full',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(result.content).toContain('echo:hello');
    } finally {
      clearTimeout(releaseTimer);
    }
    const entries = f.readLog();
    expect(entries.filter(e => e.message?.method === 'session/load').length).toBeGreaterThanOrEqual(2);
    expect(entries.some(e => e.message?.method === 'session/resume')).toBe(false);
  });

  it('fails the original lease conflict after the bounded wait when another process never releases', async () => {
    const f = createFixture();
    const leaseFile = join(f.root, 'permanent.lease');
    writeFileSync(leaseFile, 'held-by-another-process');
    await expect(runSingleTurn({
      executable: f.bin,
      cwd: f.root,
      env: { ...f.env, ATOMCODE_ACP_LEASE_FILE: leaseFile },
      nativeSessionId: 'acp-permanent-lease',
      content: 'hello',
      permission: 'full',
      onUserInput: async () => ({}),
    }, new AbortController().signal)).rejects.toThrow(/session is active in another atomcode process/);
    expect(f.readLog().filter(e => e.message?.method === 'session/resume').length).toBeGreaterThan(1);
  }, 20_000);

  it('unparks pending permission RPC on abort and lets close(true) cancel cooperatively without duplicate session/cancel', async () => {
    // 1. Aborting during session/request_permission replies with cancelled outcome so AtomCode unparks promptly.
    const fPerm = createFixture();
    const sPerm = new AtomcodeAcpSession({
      executable: fPerm.bin,
      cwd: fPerm.root,
      env: fPerm.env,
      permission: 'smart',
      idleTimeoutMs: 30_000,
    });
    let permWaiting = false;
    const permController = new AbortController();
    const permTurn = sPerm.runTurn({
      content: 'ask-permission',
      onInteractionPending: w => { permWaiting = w; },
      onUserInput: async (_method, _params, signal) => {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return { outcome: { outcome: 'cancelled' } };
      },
    }, permController.signal);
    await waitFor(() => permWaiting);
    const tPerm = Date.now();
    permController.abort();
    await expect(permTurn).rejects.toThrow(/aborted/);
    // Must settle via the cooperative cancel reply before the 1500ms grace teardown.
    expect(Date.now() - tPerm).toBeLessThan(CANCEL_GRACE_TIMEOUT_MS);
    await waitFor(() =>
      fPerm.readLog().some(e => e.event === 'interaction_cancelled' && e.id === 'perm-1')
      && fPerm.readLog().some(e => e.event === 'cancel_received'),
    );
    expect(fPerm.readLog().some(e => e.event === 'interaction_cancelled' && e.id === 'perm-1')).toBe(true);
    expect(fPerm.readLog().filter(e => e.event === 'cancel_received')).toHaveLength(1);
    await waitFor(() => fPerm.readLog().some(e => e.event === 'prompt_cancel_reply'));
    expect(fPerm.readLog().filter(e => e.event === 'prompt_cancel_reply')).toHaveLength(1);
    await sPerm.close();

    // 2. close(true) during an active turn sends session/cancel once and waits cooperatively instead of SIGKILLing at 1ms.
    const fGrace = createFixture({ ATOMCODE_ACP_CANCEL_DELAY_MS: '150' });
    const sGrace = new AtomcodeAcpSession({
      executable: fGrace.bin,
      cwd: fGrace.root,
      env: fGrace.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    const hangTurn = sGrace.runTurn({
      content: 'hang',
      onUserInput: async () => ({}),
    }, new AbortController().signal);
    await waitFor(() => fGrace.readLog().some(e => e.message?.method === 'session/prompt'));
    const tGrace = Date.now();
    await sGrace.close(true);
    await expect(hangTurn).rejects.toThrow(/aborted|closed/);
    expect(Date.now() - tGrace).toBeGreaterThanOrEqual(120);
    // The 150ms delayed cooperative reply must settle before the 1500ms grace escalation.
    expect(Date.now() - tGrace).toBeLessThan(CANCEL_GRACE_TIMEOUT_MS);
    await waitFor(() => fGrace.readLog().some(e => e.event === 'cancel_received'));
    expect(fGrace.readLog().filter(e => e.event === 'cancel_received')).toHaveLength(1);
    await waitFor(() => fGrace.readLog().some(e => e.event === 'prompt_cancel_reply'));
    expect(fGrace.readLog().filter(e => e.event === 'prompt_cancel_reply')).toHaveLength(1);
  });

  it('settles active turns and teardown promptly on OS exit even when a detached grandchild inherits stdio', async () => {
    const f = createFixture();
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    const grandchildPids: number[] = [];
    try {
      const seed = await session.runTurn({
        content: 'seed',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(seed.sessionId).toBe('acp-fixture-session-1');

      // 1. Mid-turn crash with detached grandchild holding stdout/stderr open must reject promptly.
      const tCrash = Date.now();
      await expect(session.runTurn({
        content: 'detached-grandchild-crash',
        onUserInput: async () => ({}),
      }, new AbortController().signal)).rejects.toThrow(/atomcode_acp_process_exited/);
      expect(Date.now() - tCrash).toBeLessThan(5_000);

      // 2. Subsequent turn must resume cleanly instead of hanging on teardownPromise.
      const recovered = await session.runTurn({
        content: 'after-detached-crash',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(recovered.content).toContain('echo:after-detached-crash');

      // 3. Force close while a hung turn has a detached grandchild holding stdio must settle promptly.
      const hangTurn = session.runTurn({
        content: 'detached-grandchild-hang',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      await waitFor(() => f.readLog().filter(e => e.event === 'grandchild_spawned').length === 2);
      const tClose = Date.now();
      await session.close(false);
      await expect(hangTurn).rejects.toThrow();
      expect(Date.now() - tClose).toBeLessThan(5_000);
    } finally {
      for (const entry of f.readLog()) {
        if (typeof entry.grandchildPid === 'number') grandchildPids.push(entry.grandchildPid);
      }
      for (const pid of grandchildPids) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
      await session.close(false);
    }
  });

  it('announces settled ACP runtime model and reasoning effort without leaking pre-config defaults or off', async () => {
    const f = createFixture();
    const defaultRuntimes: unknown[] = [];
    const defaultEfforts: unknown[] = [];
    const defaultSession = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'full',
      idleTimeoutMs: 0,
      onRuntime: r => defaultRuntimes.push(r),
      onReasoningEffort: e => defaultEfforts.push(e),
    });
    await defaultSession.runTurn({ content: 'default-turn', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(defaultRuntimes).toEqual([{ model: 'demo-default' }]);
    expect(defaultEfforts).toEqual([null]);

    const configuredRuntimes: unknown[] = [];
    const configuredEfforts: unknown[] = [];
    const configuredSession = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      model: 'codingplan/glm-5',
      effort: 'high',
      permission: 'full',
      idleTimeoutMs: 60_000,
      onRuntime: r => configuredRuntimes.push(r),
      onReasoningEffort: e => configuredEfforts.push(e),
    });
    try {
      // Turn 1 settles on the configured values once without emitting pre-config defaults first.
      await configuredSession.runTurn({ content: 'turn-1', onUserInput: async () => ({}) }, new AbortController().signal);
      expect(configuredRuntimes).toEqual([{ model: 'codingplan/glm-5', reasoningEffort: 'high' }]);
      expect(configuredEfforts).toEqual(['high']);

      // Turn 2 reuses the warm connection: runTurn first replays the settled
      // snapshot once (so a replacement worker reattaching to this surviving
      // runner recovers state; the same worker's publish dedupe absorbs the
      // duplicate), then observes mid-turn config_option_update changes,
      // including clearing effort back to null when ACP switches to off.
      await configuredSession.runTurn({ content: 'runtime-update', onUserInput: async () => ({}) }, new AbortController().signal);
      expect(configuredRuntimes).toEqual([
        { model: 'codingplan/glm-5', reasoningEffort: 'high' },
        { model: 'codingplan/glm-5', reasoningEffort: 'high' },
        { model: 'codingplan/glm-5', reasoningEffort: 'max' },
        { model: 'codingplan/glm-5' },
      ]);
      expect(configuredEfforts).toEqual(['high', 'high', 'max', null]);
    } finally {
      await configuredSession.close(true);
    }
  });

  it('re-announces the settled snapshot on a cold resume after idle release even when values are unchanged', async () => {
    // Review R3 shape: idleTimeoutMs=0 closes the ACP connection after turn 1;
    // turn 2 opens a fresh connection and resumes the same native session. The
    // outer AtomcodeAcpSession keeps announcedRuntime across reconnects, so the
    // unchanged settle snapshot is deduped away today -- a replacement worker
    // that cleared daemon state at its generation bind would never recover the
    // card. The settle announcement must force through the session dedupe once
    // per connection; the same worker's publish dedupe absorbs the duplicate.
    const f = createFixture();
    const runtimes: unknown[] = [];
    const efforts: unknown[] = [];
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      model: 'codingplan/glm-5',
      effort: 'high',
      permission: 'full',
      idleTimeoutMs: 0,
      onRuntime: r => runtimes.push(r),
      onReasoningEffort: e => efforts.push(e),
    });
    try {
      await session.runTurn({ content: 'cold-replay-one', onUserInput: async () => ({}) }, new AbortController().signal);
      expect(runtimes).toEqual([{ model: 'codingplan/glm-5', reasoningEffort: 'high' }]);
      expect(efforts).toEqual(['high']);

      await session.runTurn({ content: 'cold-replay-two', onUserInput: async () => ({}) }, new AbortController().signal);
      expect(runtimes).toEqual([
        { model: 'codingplan/glm-5', reasoningEffort: 'high' },
        { model: 'codingplan/glm-5', reasoningEffort: 'high' },
      ]);
      expect(efforts).toEqual(['high', 'high']);
    } finally {
      await session.close(true);
    }
  });

  it('uses server-acknowledged effort, handles coalesced early updates, ignores failed handshakes, and keeps callbacks cosmetic', async () => {
    // 1. Server clamps requested 'max' to 'high' -> report acknowledged 'high', not requested 'max'.
    const clamp = createFixture({ ATOMCODE_ACP_SCENARIO: 'server-clamp-effort' });
    const clampedRuntimes: unknown[] = [];
    const clampedEfforts: unknown[] = [];
    const clampSession = new AtomcodeAcpSession({
      executable: clamp.bin,
      cwd: clamp.root,
      env: clamp.env,
      effort: 'max',
      permission: 'full',
      idleTimeoutMs: 0,
      onRuntime: r => clampedRuntimes.push(r),
      onReasoningEffort: e => clampedEfforts.push(e),
    });
    await clampSession.runTurn({ content: 'clamped', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(clampedRuntimes).toEqual([{ model: 'demo-default', reasoningEffort: 'high' }]);
    expect(clampedEfforts).toEqual(['high']);

    // 2. Coalesced early config_option_update in same stdout chunk as session/new applies matching session only.
    const early = createFixture({ ATOMCODE_ACP_SCENARIO: 'early-runtime' });
    const earlyRuntimes: unknown[] = [];
    const earlyEfforts: unknown[] = [];
    const earlySession = new AtomcodeAcpSession({
      executable: early.bin,
      cwd: early.root,
      env: early.env,
      permission: 'full',
      idleTimeoutMs: 0,
      onRuntime: r => earlyRuntimes.push(r),
      onReasoningEffort: e => earlyEfforts.push(e),
    });
    await earlySession.runTurn({ content: 'early', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(earlyRuntimes).toEqual([{ model: 'codingplan/glm-5', reasoningEffort: 'high' }]);
    expect(earlyEfforts).toEqual(['high']);

    // 3. Failed configure() must never emit pre-config runtime/effort.
    const failed = createFixture();
    const failedRuntimes: unknown[] = [];
    const failedEfforts: unknown[] = [];
    const failedSession = new AtomcodeAcpSession({
      executable: failed.bin,
      cwd: failed.root,
      env: failed.env,
      model: 'nonexistent-model',
      permission: 'full',
      idleTimeoutMs: 0,
      onRuntime: r => failedRuntimes.push(r),
      onReasoningEffort: e => failedEfforts.push(e),
    });
    await expect(failedSession.runTurn({ content: 'fail', onUserInput: async () => ({}) }, new AbortController().signal))
      .rejects.toThrow(/不支持配置 model=nonexistent-model/);
    expect(failedRuntimes).toEqual([]);
    expect(failedEfforts).toEqual([]);

    // 4. Config without model option skips empty onRuntime({}) while still reporting effort=null.
    const noModel = createFixture({ ATOMCODE_ACP_SCENARIO: 'no-model-config' });
    const noModelRuntimes: unknown[] = [];
    const noModelEfforts: unknown[] = [];
    const noModelSession = new AtomcodeAcpSession({
      executable: noModel.bin,
      cwd: noModel.root,
      env: noModel.env,
      permission: 'full',
      idleTimeoutMs: 0,
      onRuntime: r => noModelRuntimes.push(r),
      onReasoningEffort: e => noModelEfforts.push(e),
    });
    await noModelSession.runTurn({ content: 'no-model', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(noModelRuntimes).toEqual([]);
    expect(noModelEfforts).toEqual([null]);

    // 5. Throwing display observers must never abort the turn.
    const throwing = createFixture();
    const throwingSession = new AtomcodeAcpSession({
      executable: throwing.bin,
      cwd: throwing.root,
      env: throwing.env,
      effort: 'high',
      permission: 'full',
      idleTimeoutMs: 0,
      onRuntime: () => { throw new Error('cosmetic runtime observer failure'); },
      onReasoningEffort: () => { throw new Error('cosmetic effort observer failure'); },
    });
    const res = await throwingSession.runTurn({ content: 'still-works', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(res.content).toContain('echo:still-works');
  });

  it('preserves wire order across coalesced resume/set_config_option/pre-response updates, honors early updates in configure(), clears stale state across reconnects, and handles category/edge/close boundaries', async () => {
    // P1-1: session/resume + post-response config_option_update in same stdout chunk.
    const resumeCoalesced = createFixture({ ATOMCODE_ACP_SCENARIO: 'resume-coalesced-update' });
    const resumeRuntimes: unknown[] = [];
    const resumeEfforts: unknown[] = [];
    const resumeSession = new AtomcodeAcpSession({
      executable: resumeCoalesced.bin,
      cwd: resumeCoalesced.root,
      env: resumeCoalesced.env,
      nativeSessionId: 'acp-existing-1',
      permission: 'full',
      idleTimeoutMs: 0,
      onRuntime: r => resumeRuntimes.push(r),
      onReasoningEffort: e => resumeEfforts.push(e),
    });
    await resumeSession.runTurn({ content: 'resumed', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(resumeRuntimes).toEqual([{ model: 'codingplan/glm-5', reasoningEffort: 'high' }]);
    expect(resumeEfforts).toEqual(['high']);

    // P1-2: session/set_config_option + post-response config_option_update in same chunk (and `{}` mode ack).
    const setPost = createFixture({ ATOMCODE_ACP_SCENARIO: 'set-option-post-update' });
    const setPostRuntimes: unknown[] = [];
    const setPostEfforts: unknown[] = [];
    const setPostSession = new AtomcodeAcpSession({
      executable: setPost.bin,
      cwd: setPost.root,
      env: setPost.env,
      model: 'codingplan/glm-5',
      effort: 'high',
      permission: 'smart',
      idleTimeoutMs: 0,
      onRuntime: r => setPostRuntimes.push(r),
      onReasoningEffort: e => setPostEfforts.push(e),
    });
    await setPostSession.runTurn({ content: 'set-post', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(setPostRuntimes).toEqual([{ model: 'codingplan/glm-5', reasoningEffort: 'max' }]);
    expect(setPostEfforts).toEqual(['max']);

    // P1-3: early config_option_update shifts model away from session/new's value; configure() must still apply requested model!
    const earlyOverride = createFixture({ ATOMCODE_ACP_SCENARIO: 'early-runtime' });
    const earlyOverrideRuntimes: unknown[] = [];
    const earlyOverrideSession = new AtomcodeAcpSession({
      executable: earlyOverride.bin,
      cwd: earlyOverride.root,
      env: earlyOverride.env,
      model: 'demo-default',
      permission: 'full',
      idleTimeoutMs: 0,
      onRuntime: r => earlyOverrideRuntimes.push(r),
    });
    const earlyOverrideRes = await earlyOverrideSession.runTurn({ content: 'check-model', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(earlyOverrideRes.content).toContain('model=demo-default');
    expect(earlyOverrideRuntimes).toEqual([{ model: 'demo-default', reasoningEffort: 'high' }]);
    expect(earlyOverride.readLog().some(e => e.message?.method === 'session/set_config_option' && e.message?.params?.configId === 'model' && e.message?.params?.value === 'demo-default')).toBe(true);

    // P2-2: pre-response config_option_update before session/new response must not overwrite newer response.
    const preResp = createFixture({ ATOMCODE_ACP_SCENARIO: 'pre-response-early-update' });
    const preRespRuntimes: unknown[] = [];
    const preRespEfforts: unknown[] = [];
    const preRespSession = new AtomcodeAcpSession({
      executable: preResp.bin,
      cwd: preResp.root,
      env: preResp.env,
      permission: 'full',
      idleTimeoutMs: 0,
      onRuntime: r => preRespRuntimes.push(r),
      onReasoningEffort: e => preRespEfforts.push(e),
    });
    await preRespSession.runTurn({ content: 'pre-resp', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(preRespRuntimes).toEqual([{ model: 'demo-default' }]);
    expect(preRespEfforts).toEqual([null]);

    // P1-4: reconnect after idle/single-turn release onto a connection omitting model & effort clears stale session state.
    const clearReconnect = createFixture({ ATOMCODE_ACP_SCENARIO: 'resume-clears-runtime' });
    const clearRuntimes: unknown[] = [];
    const clearEfforts: unknown[] = [];
    const clearSession = new AtomcodeAcpSession({
      executable: clearReconnect.bin,
      cwd: clearReconnect.root,
      env: clearReconnect.env,
      permission: 'full',
      idleTimeoutMs: 0,
      onRuntime: r => clearRuntimes.push(r),
      onReasoningEffort: e => clearEfforts.push(e),
    });
    // Turn 1: session/new reports model=demo-default and reasoning_effort=high.
    await clearSession.runTurn({ content: 'turn-1', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(clearRuntimes).toEqual([{ model: 'demo-default', reasoningEffort: 'high' }]);
    expect(clearEfforts).toEqual(['high']);
    // Turn 2: session/resume omits both model & reasoning_effort -> must emit clearing `{}` and `null`!
    await clearSession.runTurn({ content: 'after-clear', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(clearRuntimes).toEqual([{ model: 'demo-default', reasoningEffort: 'high' }, {}]);
    expect(clearEfforts).toEqual(['high', null]);

    // Category fallback + oversized/empty model clearing + late config_option_update during close suppressed.
    const cat = createFixture({ ATOMCODE_ACP_SCENARIO: 'category-fallback' });
    const catRuntimes: unknown[] = [];
    const catEfforts: unknown[] = [];
    const catSession = new AtomcodeAcpSession({
      executable: cat.bin,
      cwd: cat.root,
      env: cat.env,
      permission: 'full',
      idleTimeoutMs: 0,
      onRuntime: r => catRuntimes.push(r),
      onReasoningEffort: e => catEfforts.push(e),
    });
    await catSession.runTurn({ content: 'runtime-edge-values', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(catRuntimes).toEqual([
      { model: 'demo-default', reasoningEffort: 'high' },
      {},
      { model: 'codingplan/glm-5' },
      {},
    ]);
    expect(catEfforts).toEqual(['high', null]);

    const lateClose = createFixture({ ATOMCODE_ACP_SCENARIO: 'close-late-update' });
    const lateCloseRuntimes: unknown[] = [];
    const lateCloseSession = new AtomcodeAcpSession({
      executable: lateClose.bin,
      cwd: lateClose.root,
      env: lateClose.env,
      permission: 'full',
      idleTimeoutMs: 0,
      onRuntime: r => lateCloseRuntimes.push(r),
    });
    await lateCloseSession.runTurn({ content: 'close-check', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(lateCloseRuntimes).toEqual([{ model: 'demo-default' }]);
  });
  it('hot-switches effort and model live on a warm connection, persists across idle-release resume, rolls back failed pairs, and queues busy effort', async () => {
    const f = createFixture();
    const runtimes: unknown[] = [];
    const efforts: unknown[] = [];
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      model: 'demo-default',
      effort: 'high',
      permission: 'full',
      idleTimeoutMs: 60_000,
      onRuntime: r => runtimes.push(r),
      onReasoningEffort: e => efforts.push(e),
    });
    try {
      // Cold idle invalid effort rejected cleanly before Turn 1.
      expect(await session.updateRuntimeConfig({ effort: 'low' }))
        .toEqual({ status: 'invalid', choices: ['high', 'max'] });

      // Turn 1 opens warm connection with demo-default + high.
      await session.runTurn({ content: 'turn-1', onUserInput: async () => ({}) }, new AbortController().signal);
      const pidAfterTurn1 = f.readLog().find((entry: any) => entry.pid)?.pid;
      expect(runtimes.at(-1)).toEqual({ model: 'demo-default', reasoningEffort: 'high' });

      // Warm idle effort switch -> applies immediately via session/set_config_option without spawning a new process.
      expect(await session.updateRuntimeConfig({ effort: 'max' }))
        .toEqual({ status: 'future_only', reason: 'cli_next_turn' });
      expect(runtimes.at(-1)).toEqual({ model: 'demo-default', reasoningEffort: 'max' });
      expect(efforts.at(-1)).toBe('max');

      // Warm idle invalid effort leaves warm connection healthy.
      expect(await session.updateRuntimeConfig({ effort: 'xhigh' }))
        .toEqual({ status: 'invalid', choices: ['high', 'max'] });

      // Warm idle paired model + invalid effort rolls back model to demo-default.
      expect(await session.updateRuntimeConfig({ model: 'codingplan/glm-5', effort: 'low' }))
        .toEqual({ status: 'invalid', choices: ['high', 'max'] });
      expect(runtimes.at(-1)).toEqual({ model: 'demo-default', reasoningEffort: 'max' });

      // Warm idle model + effort switch succeeds live.
      expect(await session.updateRuntimeConfig({ model: 'codingplan/glm-5', effort: 'high' }))
        .toEqual({ status: 'applied' });
      expect(runtimes.at(-1)).toEqual({ model: 'codingplan/glm-5', reasoningEffort: 'high' });

      // Turn 2 reuses the exact same warm ACP child (no respawn!).
      await session.runTurn({ content: 'turn-2', onUserInput: async () => ({}) }, new AbortController().signal);
      const spawnPids = [...new Set(f.readLog().filter((entry: any) => entry.pid).map((entry: any) => entry.pid))];
      expect(spawnPids).toEqual([pidAfterTurn1]);

      // Busy turn: effort update queues for next turn without interrupting; model switch returns unavailable.
      const releasePath = join(f.root, 'release-busy');
      const busyTurn = session.runTurn({
        content: `wait-file:${releasePath}`,
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      await new Promise(r => setTimeout(r, 80));
      expect(await session.updateRuntimeConfig({ model: 'demo-default' })).toEqual({ status: 'unavailable' });
      expect(await session.updateRuntimeConfig({ effort: 'max' }))
        .toEqual({ status: 'future_only', reason: 'cli_next_turn' });
      writeFileSync(releasePath, 'go\n');
      await busyTurn;

      // Turn 4 applies the queued 'max' before session/prompt on the same warm child.
      await session.runTurn({ content: 'turn-4', onUserInput: async () => ({}) }, new AbortController().signal);
      expect(runtimes.at(-1)).toEqual({ model: 'codingplan/glm-5', reasoningEffort: 'max' });
    } finally {
      await session.close(true);
    }

    // Idle release + resume: a fresh session with idleTimeoutMs=0 verifies hot-switched desiredModel/desiredEffort survive reconnect.
    const f2 = createFixture();
    const s2Runtimes: unknown[] = [];
    const s2 = new AtomcodeAcpSession({
      executable: f2.bin,
      cwd: f2.root,
      env: { ...f2.env, ATOMCODE_HOME: join(f2.root, 'home') },
      model: 'demo-default',
      effort: 'high',
      permission: 'full',
      idleTimeoutMs: 0,
      onRuntime: r => s2Runtimes.push(r),
    });
    try {
      mkdirSync(join(f2.root, 'home'), { recursive: true });
      writeFileSync(join(f2.root, 'home', 'config.toml'), '[models."codingplan/glm-5"]\nmodel = "glm-5"\n[models.demo-default]\nmodel = "demo"\n');
      await s2.runTurn({ content: 's2-t1', onUserInput: async () => ({}) }, new AbortController().signal);
      expect(s2Runtimes.at(-1)).toEqual({ model: 'demo-default', reasoningEffort: 'high' });

      // After idleTimeoutMs=0 closed the ACP child, cold update validates config.toml & persists to next open().
      expect(await s2.updateRuntimeConfig({ model: 'codingplan/glm-5', effort: 'max' }))
        .toEqual({ status: 'future_only', reason: 'cli_next_turn' });
      await s2.runTurn({ content: 's2-t2', onUserInput: async () => ({}) }, new AbortController().signal);
      expect(s2Runtimes.at(-1)).toEqual({ model: 'codingplan/glm-5', reasoningEffort: 'max' });
    } finally {
      await s2.close(true);
    }

    // Category-fallback option IDs (custom_model_id / custom_effort_id) are sent on the wire instead of literals.
    const cat = createFixture({ ATOMCODE_ACP_SCENARIO: 'category-fallback' });
    const catRuntimes: unknown[] = [];
    const catSession = new AtomcodeAcpSession({
      executable: cat.bin,
      cwd: cat.root,
      env: cat.env,
      model: 'codingplan/glm-5',
      effort: 'high',
      permission: 'full',
      idleTimeoutMs: 60_000,
      onRuntime: r => catRuntimes.push(r),
    });
    try {
      await catSession.runTurn({ content: 'cat-t1', onUserInput: async () => ({}) }, new AbortController().signal);
      expect(await catSession.updateRuntimeConfig({ effort: 'max' }))
        .toEqual({ status: 'future_only', reason: 'cli_next_turn' });
      const setCalls = cat.readLog()
        .map((entry: any) => entry.message)
        .filter((msg: any) => msg?.method === 'session/set_config_option');
      expect(setCalls.some((msg: any) => msg.params?.configId === 'custom_model_id' && msg.params?.value === 'codingplan/glm-5')).toBe(true);
      expect(setCalls.some((msg: any) => msg.params?.configId === 'custom_effort_id' && msg.params?.value === 'max')).toBe(true);
      expect(catRuntimes.at(-1)).toEqual({ model: 'codingplan/glm-5', reasoningEffort: 'max' });
    } finally {
      await catSession.close(true);
    }
  });

  it('repairs AtomCode mcp.json before ACP spawn only when BOTMUX_MCP_GATEWAY_REQUIRED=1 and surfaces warnings non-fatally', async () => {
    // Without BOTMUX_MCP_GATEWAY_REQUIRED=1: never touches mcp.json.
    // createFixture() inherits process.env, and review/CI-adjacent runs may
    // carry an ambient BOTMUX_MCP_GATEWAY_REQUIRED=1 from the hosting Botmux
    // worker; pin it to empty so this case stays hermetic (the gate is a strict
    // `!== '1'` check, so '' disables the ensure path).
    const noGw = createFixture();
    const noGwHome = join(noGw.root, 'atom-nogw');
    mkdirSync(noGwHome, { recursive: true });
    const noGwSession = new AtomcodeAcpSession({
      executable: noGw.bin,
      cwd: noGw.root,
      env: { ...noGw.env, ATOMCODE_HOME: noGwHome, BOTMUX_MCP_GATEWAY_REQUIRED: '' },
      permission: 'full',
      idleTimeoutMs: 0,
    });
    await noGwSession.runTurn({ content: 'no-gw', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(existsSync(join(noGwHome, 'mcp.json'))).toBe(false);

    // With BOTMUX_MCP_GATEWAY_REQUIRED=1: installs before initial open AND repairs if disabled before idle reopen.
    const withGw = createFixture();
    const gwHome = join(withGw.root, 'atom-gw');
    mkdirSync(gwHome, { recursive: true });
    const gwConfig = join(gwHome, 'mcp.json');
    const warnings: string[] = [];
    const gwSession = new AtomcodeAcpSession({
      executable: withGw.bin,
      cwd: withGw.root,
      env: {
        ...withGw.env,
        ATOMCODE_HOME: gwHome,
        BOTMUX_MCP_GATEWAY_REQUIRED: '1',
        BOTMUX_MCP_GATEWAY_INSTALL_ENTRY: JSON.stringify({
          command: '/bin/frozen-botmux',
          args: ['mcp', 'serve'],
          maxToolTimeoutMs: 420_000,
        }),
      },
      permission: 'full',
      idleTimeoutMs: 0,
      onWarning: w => warnings.push(w),
    });
    await gwSession.runTurn({ content: 'turn-1', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(warnings).toEqual([]);
    expect(JSON.parse(readFileSync(gwConfig, 'utf8')).mcpServers.botmux).toEqual({
      args: ['mcp', 'serve'],
      command: '/bin/frozen-botmux',
      disabled: false,
      env: { BOTMUX_MCP_GATEWAY: '1' },
      timeout_ms: 420_000,
    });

    // Externally disable botmux between idle ACP spawns; Turn 2 must repair it before spawning again.
    writeFileSync(gwConfig, JSON.stringify({
      mcpServers: {
        keep: { command: '/bin/keep', args: [] },
        botmux: { command: '/bin/frozen-botmux', args: ['mcp', 'serve'], disabled: true, env: { BOTMUX_MCP_GATEWAY: '1' }, timeout_ms: 420_000 },
      },
    }));
    await gwSession.runTurn({ content: 'turn-2', onUserInput: async () => ({}) }, new AbortController().signal);
    const repaired = JSON.parse(readFileSync(gwConfig, 'utf8'));
    expect(repaired.mcpServers.keep.command).toBe('/bin/keep');
    expect(repaired.mcpServers.botmux.disabled).toBe(false);

    // Commented/malformed mcp.json emits a warning without aborting the turn or clobbering the file.
    const commented = '// user comment\n{"mcpServers":{}}\n';
    writeFileSync(gwConfig, commented);
    const res3 = await gwSession.runTurn({ content: 'turn-3', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(res3.content).toContain('echo:turn-3');
    expect(warnings).toEqual(['invalid_cli_mcp_json_config']);
    expect(readFileSync(gwConfig, 'utf8')).toBe(commented);

    // A throwing onWarning observer must remain strictly non-fatal.
    const throwingWarnSession = new AtomcodeAcpSession({
      executable: withGw.bin,
      cwd: withGw.root,
      env: {
        ...withGw.env,
        ATOMCODE_HOME: gwHome,
        BOTMUX_MCP_GATEWAY_REQUIRED: '1',
      },
      permission: 'full',
      idleTimeoutMs: 0,
      onWarning: () => { throw new Error('observer_boom'); },
    });
    const res4 = await throwingWarnSession.runTurn({ content: 'turn-4', onUserInput: async () => ({}) }, new AbortController().signal);
    expect(res4.content).toContain('echo:turn-4');
  });
});

describe('AtomcodeAcpSession atomic cancel stdin write', () => {
  function parseNdjsonChunk(chunk: string): unknown[] {
    expect(chunk.endsWith('\n')).toBe(true);
    return chunk.slice(0, -1).split('\n').map(line => JSON.parse(line));
  }

  it('coalesces pending elicitation/create cancel response and session/cancel into a single stdin.write', async () => {
    const f = createFixture();
    const stdinWrites: string[] = [];
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'smart',
      idleTimeoutMs: 30_000,
      onStdinWrite: chunk => stdinWrites.push(chunk),
    });
    let waiting = false;
    const controller = new AbortController();
    const turn = session.runTurn({
      content: 'ask-form',
      onInteractionPending: w => { waiting = w; },
      onUserInput: async (_method, _params, signal) => {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return { action: 'cancel' };
      },
    }, controller.signal);

    try {
      await waitFor(() => waiting);
      const writesBeforeAbort = stdinWrites.length;
      controller.abort();
      await expect(turn).rejects.toThrow(/aborted/);

      const cancelWrites = stdinWrites.slice(writesBeforeAbort);
      expect(cancelWrites).toHaveLength(1);
      expect(parseNdjsonChunk(cancelWrites[0]!)).toEqual([
        { jsonrpc: '2.0', id: 'form-1', result: { action: 'cancel' } },
        { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'acp-fixture-session-1' } },
      ]);

      await waitFor(() =>
        f.readLog().some(e => e.event === 'interaction_cancelled' && e.id === 'form-1')
        && f.readLog().some(e => e.event === 'prompt_cancel_reply'),
      );
      expect(f.readLog().filter(e => e.event === 'cancel_received')).toHaveLength(1);
      expect(f.readLog().filter(e => e.event === 'prompt_cancel_reply')).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  it('coalesces pending session/request_permission cancel response and session/cancel into a single stdin.write', async () => {
    const f = createFixture();
    const stdinWrites: string[] = [];
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'smart',
      idleTimeoutMs: 30_000,
      onStdinWrite: chunk => stdinWrites.push(chunk),
    });
    let waiting = false;
    const controller = new AbortController();
    const turn = session.runTurn({
      content: 'ask-permission',
      onInteractionPending: w => { waiting = w; },
      onUserInput: async (_method, _params, signal) => {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return { outcome: { outcome: 'cancelled' } };
      },
    }, controller.signal);

    try {
      await waitFor(() => waiting);
      const writesBeforeAbort = stdinWrites.length;
      controller.abort();
      await expect(turn).rejects.toThrow(/aborted/);

      const cancelWrites = stdinWrites.slice(writesBeforeAbort);
      expect(cancelWrites).toHaveLength(1);
      expect(parseNdjsonChunk(cancelWrites[0]!)).toEqual([
        { jsonrpc: '2.0', id: 'perm-1', result: { outcome: { outcome: 'cancelled' } } },
        { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'acp-fixture-session-1' } },
      ]);

      await waitFor(() =>
        f.readLog().some(e => e.event === 'interaction_cancelled' && e.id === 'perm-1')
        && f.readLog().some(e => e.event === 'prompt_cancel_reply'),
      );
      expect(f.readLog().filter(e => e.event === 'cancel_received')).toHaveLength(1);
      expect(f.readLog().filter(e => e.event === 'prompt_cancel_reply')).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  it('coalesces multiple concurrent pending interactions and session/cancel into a single stdin.write', async () => {
    const f = createFixture();
    const stdinWrites: string[] = [];
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'smart',
      idleTimeoutMs: 30_000,
      onStdinWrite: chunk => stdinWrites.push(chunk),
    });
    const receivedMethods: string[] = [];
    const controller = new AbortController();
    const turn = session.runTurn({
      content: 'ask-both',
      onUserInput: async (method, _params, signal) => {
        receivedMethods.push(method);
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return method === 'session/request_permission'
          ? { outcome: { outcome: 'cancelled' } }
          : { action: 'cancel' };
      },
    }, controller.signal);

    try {
      await waitFor(() => receivedMethods.length === 2);
      const writesBeforeAbort = stdinWrites.length;
      controller.abort();
      await expect(turn).rejects.toThrow(/aborted/);

      const cancelWrites = stdinWrites.slice(writesBeforeAbort);
      expect(cancelWrites).toHaveLength(1);
      expect(parseNdjsonChunk(cancelWrites[0]!)).toEqual([
        { jsonrpc: '2.0', id: 'form-1', result: { action: 'cancel' } },
        { jsonrpc: '2.0', id: 'perm-1', result: { outcome: { outcome: 'cancelled' } } },
        { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'acp-fixture-session-1' } },
      ]);

      await waitFor(() =>
        f.readLog().some(e => e.event === 'interaction_cancelled' && e.id === 'form-1')
        && f.readLog().some(e => e.event === 'interaction_cancelled' && e.id === 'perm-1')
        && f.readLog().some(e => e.event === 'prompt_cancel_reply'),
      );
      expect(f.readLog().filter(e => e.event === 'cancel_received')).toHaveLength(1);
      expect(f.readLog().filter(e => e.event === 'prompt_cancel_reply')).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  it('writes a single session/cancel frame on abort when no interaction is pending', async () => {
    const f = createFixture();
    const stdinWrites: string[] = [];
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
      onStdinWrite: chunk => stdinWrites.push(chunk),
    });
    const controller = new AbortController();
    const turn = session.runTurn({
      content: 'hang',
      onUserInput: async () => ({}),
    }, controller.signal);

    try {
      await waitFor(() => f.readLog().some(e => e.message?.method === 'session/prompt'));
      const writesBeforeAbort = stdinWrites.length;
      controller.abort();
      await expect(turn).rejects.toThrow(/aborted/);

      const cancelWrites = stdinWrites.slice(writesBeforeAbort);
      expect(cancelWrites).toHaveLength(1);
      expect(parseNdjsonChunk(cancelWrites[0]!)).toEqual([
        { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'acp-fixture-session-1' } },
      ]);

      await waitFor(() => f.readLog().some(e => e.event === 'prompt_cancel_reply'));
      expect(f.readLog().filter(e => e.event === 'cancel_received')).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  it('handles already-closed child stdin and throwing onStdinWrite observer safely without uncaught errors', async () => {
    // 1. Child closes its stdin pipe while staying alive -> abort rejects cleanly with no uncaught EPIPE.
    const fClosed = createFixture();
    const sClosed = new AtomcodeAcpSession({
      executable: fClosed.bin,
      cwd: fClosed.root,
      env: fClosed.env,
      permission: 'smart',
      idleTimeoutMs: 30_000,
    });
    let waitingClosed = false;
    const closedController = new AbortController();
    const closedTurn = sClosed.runTurn({
      content: 'ask-form-close-stdin',
      onInteractionPending: w => { waitingClosed = w; },
      onUserInput: async (_method, _params, signal) => {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return { action: 'cancel' };
      },
    }, closedController.signal);

    try {
      await waitFor(() => waitingClosed && fClosed.readLog().some(e => e.event === 'stdin_closed'));
      const tClosed = Date.now();
      closedController.abort();
      await expect(closedTurn).rejects.toThrow(/aborted|transport_closed/);
      expect(Date.now() - tClosed).toBeLessThan(CANCEL_GRACE_TIMEOUT_MS + 3_000);
    } finally {
      await sClosed.close(false);
    }

    // 2. A throwing onStdinWrite observer stays strictly non-fatal during cooperative cancel.
    const fThrow = createFixture();
    const sThrow = new AtomcodeAcpSession({
      executable: fThrow.bin,
      cwd: fThrow.root,
      env: fThrow.env,
      permission: 'smart',
      idleTimeoutMs: 30_000,
      onStdinWrite: () => { throw new Error('stdin_observer_boom'); },
    });
    let waitingThrow = false;
    const throwController = new AbortController();
    const throwTurn = sThrow.runTurn({
      content: 'ask-form',
      onInteractionPending: w => { waitingThrow = w; },
      onUserInput: async (_method, _params, signal) => {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return { action: 'cancel' };
      },
    }, throwController.signal);

    try {
      await waitFor(() => waitingThrow);
      throwController.abort();
      await expect(throwTurn).rejects.toThrow(/aborted/);
      await waitFor(() =>
        fThrow.readLog().some(e => e.event === 'interaction_cancelled' && e.id === 'form-1')
        && fThrow.readLog().some(e => e.event === 'prompt_cancel_reply'),
      );
    } finally {
      await sThrow.close();
    }
  });

  it('coalesces pending interaction cancels and session/cancel into a single stdin.write on close(false)', async () => {
    const f = createFixture();
    const stdinWrites: string[] = [];
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'smart',
      idleTimeoutMs: 30_000,
      onStdinWrite: chunk => stdinWrites.push(chunk),
    });
    const receivedMethods: string[] = [];
    const turn = session.runTurn({
      content: 'ask-both',
      onUserInput: async (method, _params, signal) => {
        receivedMethods.push(method);
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return method === 'session/request_permission'
          ? { outcome: { outcome: 'cancelled' } }
          : { action: 'cancel' };
      },
    }, new AbortController().signal);

    await waitFor(() => receivedMethods.length === 2);
    const writesBeforeClose = stdinWrites.length;
    await session.close(false);
    await expect(turn).rejects.toThrow(/aborted|closed/);

    const cancelWrites = stdinWrites.slice(writesBeforeClose);
    expect(cancelWrites).toHaveLength(1);
    expect(parseNdjsonChunk(cancelWrites[0]!)).toEqual([
      { jsonrpc: '2.0', id: 'form-1', result: { action: 'cancel' } },
      { jsonrpc: '2.0', id: 'perm-1', result: { outcome: { outcome: 'cancelled' } } },
      { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'acp-fixture-session-1' } },
    ]);
  });
});

describe('AtomcodeAcpSession warm-cancel, stderr ring buffer, stdout noise & user-input resilience', () => {
  it('preserves the warm ACP subprocess and in-session state after cooperative cancel', async () => {
    const f = createFixture();
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });

    try {
      const r1 = await session.runTurn({
        content: 'remember:warm-state-42',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(r1.content).toBe('remembered:warm-state-42');
      const pidBeforeCancel = f.readLog().find(e => Array.isArray(e.args))?.pid;
      expect(typeof pidBeforeCancel).toBe('number');

      // Cooperative cancel via AbortSignal settles with stopReason: 'cancelled' and keeps process alive.
      const controller = new AbortController();
      const cancelTurn = session.runTurn({
        content: 'hang',
        onUserInput: async () => ({}),
      }, controller.signal);
      await waitFor(() => f.readLog().filter(e => e.message?.method === 'session/prompt').length === 2);
      controller.abort();
      await expect(cancelTurn).rejects.toThrow(/atomcode_acp_aborted/);
      expect(isPidAlive(pidBeforeCancel)).toBe(true);

      // Next turn runs on the exact same warm process and still sees in-session memory!
      const rRecall = await session.runTurn({
        content: 'recall',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(rRecall.content).toBe('recalled:warm-state-42');
    } finally {
      await session.close(true);
    }

    const entries = f.readLog();
    expect(entries.filter(e => Array.isArray(e.args))).toHaveLength(1);
    expect(entries.filter(e => e.message?.method === 'session/resume')).toHaveLength(0);
    // Only the AbortSignal-driven `hang` cancel settles cooperatively (the
    // unused direct session.cancel() API was removed in R3).
    expect(entries.filter(e => e.event === 'prompt_cancel_reply')).toHaveLength(1);
  });

  it('captures bounded 16 KiB stderr diagnostics in exit errors and strips noisy telemetry banners', async () => {
    // 1. Plain stderr error surfaces in exit error & getStderrDiagnostics().
    const f1 = createFixture();
    const s1 = new AtomcodeAcpSession({
      executable: f1.bin,
      cwd: f1.root,
      env: f1.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    try {
      await expect(s1.runTurn({
        content: 'crash-with-stderr',
        onUserInput: async () => ({}),
      }, new AbortController().signal)).rejects.toThrow(
        /atomcode_acp_process_exited: Error: authentication failed \(401 invalid token\)/,
      );
      expect(s1.getStderrDiagnostics()).toContain('authentication failed');
    } finally {
      await s1.close(false);
    }

    // 2. Telemetry notices are stripped so the real EPERM diagnostic surfaces cleanly.
    const f2 = createFixture();
    const s2 = new AtomcodeAcpSession({
      executable: f2.bin,
      cwd: f2.root,
      env: f2.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    try {
      await expect(s2.runTurn({
        content: 'crash-with-telemetry-and-stderr',
        onUserInput: async () => ({}),
      }, new AbortController().signal)).rejects.toThrow(
        /^atomcode_acp_process_exited: Error: EPERM opening config\.toml$/,
      );
    } finally {
      await s2.close(false);
    }

    // 3. Oversized (>16 KiB) stderr is bounded to a 16 KiB tail ring buffer preserving the latest marker.
    const f3 = createFixture();
    const s3 = new AtomcodeAcpSession({
      executable: f3.bin,
      cwd: f3.root,
      env: f3.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    try {
      await expect(s3.runTurn({
        content: 'crash-with-huge-stderr',
        onUserInput: async () => ({}),
      }, new AbortController().signal)).rejects.toThrow(/TAIL_DIAGNOSTIC_MARKER_999/);
      expect(Buffer.byteLength(s3.getStderrDiagnostics(), 'utf8')).toBeLessThanOrEqual(16_384);
      expect(s3.getStderrDiagnostics()).toContain('TAIL_DIAGNOSTIC_MARKER_999');
    } finally {
      await s3.close(false);
    }
  });

  it('tolerates stray non-JSON stdout lines during active and idle states without crashing the ACP session', async () => {
    const f = createFixture();
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    try {
      const r1 = await session.runTurn({
        content: 'stdout-noise',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(r1.content).toBe('survived-stdout-noise');

      const r2 = await session.runTurn({
        content: 'idle-stdout-noise-after-turn',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(r2.content).toBe('ok-before-idle-noise');

      // Give the idle non-JSON line time to arrive on stdout.
      await new Promise(r => setTimeout(r, 80));

      const r3 = await session.runTurn({
        content: 'still-warm',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(r3.content).toContain('echo:still-warm');
    } finally {
      await session.close(true);
    }

    const entries = f.readLog();
    expect(entries.filter(e => Array.isArray(e.args))).toHaveLength(1);
    expect(entries.filter(e => e.message?.method === 'session/resume')).toHaveLength(0);
  });

  it('keeps the warm ACP subprocess alive when user-input Ask cards time out or are cancelled', async () => {
    const f = createFixture();
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'smart',
      idleTimeoutMs: 30_000,
    });
    const ctx = { sessionId: 'sess-1', larkAppId: 'cli_test', chatId: 'oc_test' };
    try {
      const rForm = await session.runTurn({
        content: 'ask-form-user-cancel',
        onUserInput: (method, params, signal) =>
          method === 'elicitation/create'
            ? bridgeAtomcodeForm(ctx, params, signal, async () => {
              throw new Error('ask not answered (timedOut)');
            })
            : bridgeAtomcodePermission(ctx, params, signal, async () => {
              throw new Error('ask not answered (timedOut)');
            }),
      }, new AbortController().signal);
      expect(rForm.content).toBe('form-uc:{"action":"cancel"}');

      const rPerm = await session.runTurn({
        content: 'ask-permission-user-cancel',
        onUserInput: (method, params, signal) =>
          method === 'elicitation/create'
            ? bridgeAtomcodeForm(ctx, params, signal, async () => {
              throw new Error('ask not answered (invalidated)');
            })
            : bridgeAtomcodePermission(ctx, params, signal, async () => {
              throw new Error('ask not answered (invalidated)');
            }),
      }, new AbortController().signal);
      expect(rPerm.content).toBe('perm-uc:{"outcome":{"outcome":"cancelled"}}');
    } finally {
      await session.close(true);
    }

    const entries = f.readLog();
    expect(entries.filter(e => Array.isArray(e.args))).toHaveLength(1);
    expect(entries.filter(e => e.message?.method === 'session/resume')).toHaveLength(0);
  });

  it('keeps the warm ACP alive and returns stopReason cancelled when an Ask-card cancel settles as cancelled without abort', async () => {
    // Review regression for PR #4797: the fixture's Ask-cancel branches normally
    // settle with end_turn; with ATOMCODE_UC_CANCEL_STOP_REASON=cancelled they
    // reproduce the wire shape the production qoder path handles on its success
    // branch (interaction cancel result -> prompt stopReason 'cancelled', no
    // local AbortSignal abort and no session/cancel notification).
    const f = createFixture({ ATOMCODE_UC_CANCEL_STOP_REASON: 'cancelled' });
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'smart',
      idleTimeoutMs: 30_000,
    });
    const ctx = { sessionId: 'sess-1', larkAppId: 'cli_test', chatId: 'oc_test' };
    try {
      const rForm = await session.runTurn({
        content: 'ask-form-user-cancel',
        onUserInput: (method, params, signal) =>
          method === 'elicitation/create'
            ? bridgeAtomcodeForm(ctx, params, signal, async () => {
              throw new Error('ask not answered (timedOut)');
            })
            : bridgeAtomcodePermission(ctx, params, signal, async () => {
              throw new Error('ask not answered (timedOut)');
            }),
      }, new AbortController().signal);
      expect(rForm.stopReason).toBe('cancelled');
      expect(rForm.content).toBe('form-uc:{"action":"cancel"}');
      const pidBefore = f.readLog().find(e => Array.isArray(e.args))?.pid;
      expect(typeof pidBefore).toBe('number');
      expect(isPidAlive(pidBefore)).toBe(true);

      const rPerm = await session.runTurn({
        content: 'ask-permission-user-cancel',
        onUserInput: (method, params, signal) =>
          method === 'elicitation/create'
            ? bridgeAtomcodeForm(ctx, params, signal, async () => {
              throw new Error('ask not answered (invalidated)');
            })
            : bridgeAtomcodePermission(ctx, params, signal, async () => {
              throw new Error('ask not answered (invalidated)');
            }),
      }, new AbortController().signal);
      expect(rPerm.stopReason).toBe('cancelled');
      expect(rPerm.content).toBe('perm-uc:{"outcome":{"outcome":"cancelled"}}');
      expect(isPidAlive(pidBefore)).toBe(true);

      // Follow-up turn reuses the exact same warm process.
      const rFollow = await session.runTurn({
        content: 'review-followup-still-warm',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(rFollow.content).toContain('echo:review-followup-still-warm');
      expect(isPidAlive(pidBefore)).toBe(true);
    } finally {
      await session.close(true);
    }

    const entries = f.readLog();
    expect(entries.filter(e => Array.isArray(e.args))).toHaveLength(1);
    expect(entries.filter(e => e.message?.method === 'session/resume')).toHaveLength(0);
  });

  it('fails closed on a truncated JSON prompt response instead of hanging the pending RPC', async () => {
    // R2 P2-2: a corrupted JSON object that is the prompt's only response must
    // surface as a protocol error (the pre-PR behavior) rather than being
    // swallowed as stdout noise and leaving the timeout-less prompt RPC pending.
    const f = createFixture();
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    try {
      await expect(session.runTurn({
        content: 'malformed-prompt-json',
        onUserInput: async () => ({}),
      }, new AbortController().signal)).rejects.toThrow(
        /atomcode_acp_frame_invalid_json|atomcode_acp_protocol_invalid|atomcode_acp_process_exited/,
      );

      // The session recovers on the next turn via a fresh connection/process.
      const r = await session.runTurn({
        content: 'recovery-after-malformed-json',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(r.content).toContain('echo:recovery-after-malformed-json');
      expect(f.readLog().filter(e => Array.isArray(e.args))).toHaveLength(2);
    } finally {
      await session.close(false);
    }
  });

  it('keeps the warm process when an external abort lands while an Ask is pending and the Ask rejection unwinds', async () => {
    // R2 P2-3 production-path guard. The unused direct session.cancel() API was
    // removed (its rejection handler only exempted turn.aborted and could fail
    // the wire on cancelRequested). The real /stop path aborts the turn signal
    // while a reverse-RPC Ask is parked; the abort-aware Ask handler rejects and
    // the connection must recognize the aborted turn without tearing down.
    const f = createFixture();
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'smart',
      idleTimeoutMs: 30_000,
    });
    const receivedMethods: string[] = [];
    const controller = new AbortController();
    const turn = session.runTurn({
      content: 'ask-both',
      onUserInput: async (method, _params, signal) => {
        receivedMethods.push(method);
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) {
            reject(new Error('ask aborted'));
            return;
          }
          signal.addEventListener('abort', () => reject(new Error('ask aborted')), { once: true });
        });
      },
    }, controller.signal);

    try {
      await waitFor(() => receivedMethods.length === 2);
      controller.abort();
      await expect(turn).rejects.toThrow(/atomcode_acp_aborted/);

      const pid = f.readLog().find(e => Array.isArray(e.args))?.pid;
      expect(typeof pid).toBe('number');
      expect(isPidAlive(pid)).toBe(true);

      // The same warm process serves the follow-up turn (no respawn/resume).
      const rRecall = await session.runTurn({
        content: 'recall',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(rRecall.content).toBe('recalled:');
      expect(isPidAlive(pid)).toBe(true);
      expect(f.readLog().filter(e => Array.isArray(e.args))).toHaveLength(1);
    } finally {
      await session.close(true);
    }
  });
});
