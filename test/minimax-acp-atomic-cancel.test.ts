import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  runMinimaxAcp,
  writeMinimaxCoalescedCancel,
  type MinimaxAcpOptions,
  type MinimaxUserInputMethod,
} from '../src/services/minimax-acp.js';
import { isLinuxZombie } from '../src/utils/process-identity.js';
import { readJsonLines } from './helpers/read-json-lines.js';
import { readRequestBodyJson } from './helpers/read-request-body.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'botmux-minimax-cancel-'));
  roots.push(root);
  const executable = join(root, 'mcode');
  const log = join(root, 'calls.jsonl');
  const prefix = tsRunnerPrefix();
  writeFileSync(
    executable,
    `#!/bin/sh\nexec ${[prefix.command, resolve('test/fixtures/fake-minimax-acp.mjs')].map(quote).join(' ')} "$@"\n`,
    { mode: 0o700 },
  );
  const options: MinimaxAcpOptions = {
    executable,
    cwd: root,
    env: {
      ...process.env,
      MINIMAX_DATA_DIR: join(root, 'data'),
      MCODE_TEST_LOG: log,
      BOTMUX_OWNER_OPEN_ID: 'ou_owner',
      __OWNER_OPEN_ID: 'ou_stale',
    },
    content: 'hello',
    permission: 'smart',
    timeoutMs: 5000,
    onUserInput: async () => ({ action: 'accept', content: {} }),
  };
  return { root, log, options, calls: () => readJsonLines(log) };
}

function parseNdjsonChunk(chunk: string): Record<string, unknown>[] {
  expect(chunk.endsWith('\n')).toBe(true);
  return chunk.trim().split('\n').map(line => JSON.parse(line));
}

async function waitFor(check: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('wait expired');
    await new Promise(r => setTimeout(r, 20));
  }
}

async function stopped(pid: number) {
  await waitFor(() => {
    if (isLinuxZombie(pid)) return true;
    try { process.kill(pid, 0); return false; } catch { return true; }
  });
}

describe('minimax ACP coalesced atomic cancel helper', () => {
  it('coalesces mixed reverse-request cancellations and session/cancel into a single stdin.write', () => {
    const writes: string[] = [];
    const observed: string[] = [];
    const stdin = {
      destroyed: false,
      writableEnded: false,
      write: vi.fn((chunk: string) => { writes.push(chunk); return true; }),
    };
    const incoming = new Map<number | string, MinimaxUserInputMethod>([
      ['form-1', 'elicitation/create'],
      ['perm-1', 'session/request_permission'],
    ]);

    const wrote = writeMinimaxCoalescedCancel(stdin, 'sess-1', incoming, chunk => observed.push(chunk));

    expect(wrote).toBe(true);
    expect(incoming.size).toBe(0);
    expect(stdin.write).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(1);
    expect(observed).toEqual(writes);
    expect(parseNdjsonChunk(writes[0]!)).toEqual([
      { jsonrpc: '2.0', id: 'form-1', result: { action: 'cancel' } },
      { jsonrpc: '2.0', id: 'perm-1', result: { outcome: { outcome: 'cancelled' } } },
      { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'sess-1' } },
    ]);
  });

  it.each([
    ['destroyed', { destroyed: true, writableEnded: false }],
    ['writableEnded', { destroyed: false, writableEnded: true }],
  ] as const)('safely no-ops without throwing when child.stdin.%s is true', (_label, state) => {
    const write = vi.fn();
    const observer = vi.fn();
    const incoming = new Map<number | string, MinimaxUserInputMethod>([
      ['perm-1', 'session/request_permission'],
    ]);

    const wrote = writeMinimaxCoalescedCancel(
      { ...state, write },
      'sess-1',
      incoming,
      observer,
    );

    expect(wrote).toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(observer).not.toHaveBeenCalled();
    expect(incoming.size).toBe(0);
  });

  it('keeps a throwing onStdinWrite observer non-fatal', () => {
    const write = vi.fn();
    const incoming = new Map<number | string, MinimaxUserInputMethod>([
      ['form-1', 'elicitation/create'],
    ]);

    const wrote = writeMinimaxCoalescedCancel(
      { destroyed: false, writableEnded: false, write },
      'sess-1',
      incoming,
      () => { throw new Error('observer_boom'); },
    );

    expect(wrote).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(incoming.size).toBe(0);
  });
});

describe('runMinimaxAcp atomic cancel and reverse-request unparking', () => {
  it('coalesces pending session/request_permission cancel and session/cancel into one stdin.write without duplicate replies', async () => {
    const f = fixture();
    const stdinWrites: string[] = [];
    const pendingEvents: boolean[] = [];
    const controller = new AbortController();
    let releaseInput!: (value: unknown) => void;
    let inputStarted = false;

    const run = runMinimaxAcp({
      ...f.options,
      content: 'permission',
      onStdinWrite: chunk => stdinWrites.push(chunk),
      onInteractionPending: waiting => pendingEvents.push(waiting),
      onUserInput: async (_method, _params, _signal) => {
        inputStarted = true;
        return await new Promise(resolve => { releaseInput = resolve; });
      },
    }, controller.signal);

    await waitFor(() => inputStarted);
    const writesBeforeAbort = stdinWrites.length;
    controller.abort();
    await expect(run).rejects.toThrow('mcode_acp_aborted');

    // Late resolution of onUserInput must not trigger a duplicate reply or extra onInteractionPending(false).
    releaseInput({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
    await new Promise(r => setTimeout(r, 20));

    const cancelWrites = stdinWrites.slice(writesBeforeAbort);
    expect(cancelWrites).toHaveLength(1);
    expect(parseNdjsonChunk(cancelWrites[0]!)).toEqual([
      { jsonrpc: '2.0', id: 'native-question', result: { outcome: { outcome: 'cancelled' } } },
      { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'session_fixture' } },
    ]);
    expect(pendingEvents).toEqual([true, false]);
    await stopped(f.calls()[0].pid);
  });

  it('coalesces pending elicitation/create cancel and session/cancel into one stdin.write without duplicate replies', async () => {
    const f = fixture();
    const stdinWrites: string[] = [];
    const pendingEvents: boolean[] = [];
    const controller = new AbortController();
    let releaseInput!: (value: unknown) => void;
    let inputStarted = false;

    const run = runMinimaxAcp({
      ...f.options,
      content: 'ask',
      onStdinWrite: chunk => stdinWrites.push(chunk),
      onInteractionPending: waiting => pendingEvents.push(waiting),
      onUserInput: async (_method, _params, _signal) => {
        inputStarted = true;
        return await new Promise(resolve => { releaseInput = resolve; });
      },
    }, controller.signal);

    await waitFor(() => inputStarted);
    const writesBeforeAbort = stdinWrites.length;
    controller.abort();
    await expect(run).rejects.toThrow('mcode_acp_aborted');

    releaseInput({ action: 'accept', content: { approach: 'safe-id', checks: ['unit-id'] } });
    await new Promise(r => setTimeout(r, 20));

    const cancelWrites = stdinWrites.slice(writesBeforeAbort);
    expect(cancelWrites).toHaveLength(1);
    expect(parseNdjsonChunk(cancelWrites[0]!)).toEqual([
      { jsonrpc: '2.0', id: 'native-question', result: { action: 'cancel' } },
      { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'session_fixture' } },
    ]);
    expect(pendingEvents).toEqual([true, false]);
    await stopped(f.calls()[0].pid);
  });

  it('coalesces concurrent elicitation/create and session/request_permission cancels with session/cancel in a single stdin.write', async () => {
    const f = fixture();
    const stdinWrites: string[] = [];
    const pendingEvents: boolean[] = [];
    const receivedMethods: MinimaxUserInputMethod[] = [];
    const resolvers: Array<(value: unknown) => void> = [];
    const controller = new AbortController();

    const run = runMinimaxAcp({
      ...f.options,
      content: 'ask-both',
      onStdinWrite: chunk => stdinWrites.push(chunk),
      onInteractionPending: waiting => pendingEvents.push(waiting),
      onUserInput: async (method, _params, _signal) => {
        receivedMethods.push(method);
        return await new Promise(resolve => { resolvers.push(resolve); });
      },
    }, controller.signal);

    await waitFor(() => receivedMethods.length === 2);
    const writesBeforeAbort = stdinWrites.length;
    controller.abort();
    await expect(run).rejects.toThrow('mcode_acp_aborted');

    for (const resolveFn of resolvers) resolveFn({ action: 'accept', content: {} });
    await new Promise(r => setTimeout(r, 20));

    const cancelWrites = stdinWrites.slice(writesBeforeAbort);
    expect(cancelWrites).toHaveLength(1);
    expect(parseNdjsonChunk(cancelWrites[0]!)).toEqual([
      { jsonrpc: '2.0', id: 'form-1', result: { action: 'cancel' } },
      { jsonrpc: '2.0', id: 'perm-1', result: { outcome: { outcome: 'cancelled' } } },
      { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'session_fixture' } },
    ]);
    expect(pendingEvents).toEqual([true, false]);
    await stopped(f.calls()[0].pid);
  });

  it('writes a single session/cancel frame on abort when no reverse request is pending', async () => {
    const f = fixture();
    const stdinWrites: string[] = [];
    const pendingEvents: boolean[] = [];
    const controller = new AbortController();

    const run = runMinimaxAcp({
      ...f.options,
      content: 'hang',
      onStdinWrite: chunk => stdinWrites.push(chunk),
      onInteractionPending: waiting => pendingEvents.push(waiting),
    }, controller.signal);

    await waitFor(() => f.calls().some(c => c.message?.method === 'session/prompt'));
    const writesBeforeAbort = stdinWrites.length;
    controller.abort();
    await expect(run).rejects.toThrow('mcode_acp_aborted');

    const cancelWrites = stdinWrites.slice(writesBeforeAbort);
    expect(cancelWrites).toHaveLength(1);
    expect(parseNdjsonChunk(cancelWrites[0]!)).toEqual([
      { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'session_fixture' } },
    ]);
    expect(pendingEvents).toEqual([]);
    await stopped(f.calls()[0].pid);
  });

  it('handles a closed child stdin pipe and a throwing onStdinWrite observer safely on abort', async () => {
    // 1. Child destroys stdin while staying alive -> abort rejects cleanly without uncaught errors.
    const fClosed = fixture();
    const pendingClosed: boolean[] = [];
    const closedController = new AbortController();
    const closedRun = runMinimaxAcp({
      ...fClosed.options,
      content: 'ask-close-stdin',
      onInteractionPending: waiting => pendingClosed.push(waiting),
      onUserInput: async (_method, _params, signal) => new Promise(resolve => {
        signal.addEventListener('abort', () => resolve({ action: 'cancel' }), { once: true });
      }),
    }, closedController.signal);

    await waitFor(() => pendingClosed.includes(true) && fClosed.calls().some(c => c.event === 'stdin_closed'));
    closedController.abort();
    await expect(closedRun).rejects.toThrow(/aborted|transport_closed/);
    expect(pendingClosed).toEqual([true, false]);
    await stopped(fClosed.calls()[0].pid);

    // 2. A throwing onStdinWrite observer remains strictly non-fatal on abort.
    const fThrow = fixture();
    const pendingThrow: boolean[] = [];
    const throwController = new AbortController();
    const throwRun = runMinimaxAcp({
      ...fThrow.options,
      content: 'permission',
      onInteractionPending: waiting => pendingThrow.push(waiting),
      onStdinWrite: () => { throw new Error('stdin_observer_boom'); },
      onUserInput: async (_method, _params, signal) => new Promise(resolve => {
        signal.addEventListener('abort', () => resolve({ outcome: { outcome: 'cancelled' } }), { once: true });
      }),
    }, throwController.signal);

    await waitFor(() => pendingThrow.includes(true));
    throwController.abort();
    await expect(throwRun).rejects.toThrow('mcode_acp_aborted');
    expect(pendingThrow).toEqual([true, false]);
    await stopped(fThrow.calls()[0].pid);
  });
});

describe('minimax-runner originDispatchAttempt forwarding', () => {
  it.each(['permission', 'ask'] as const)(
    'forwards originDispatchAttempt alongside originTurnId in Ask requests for %s',
    async content => {
      const f = fixture();
      mkdirSync(join(f.root, '.botmux'), { mode: 0o700 });
      writeFileSync(join(f.root, '.botmux/.dashboard-secret'), 'isolated-test-secret', { mode: 0o600 });
      let pendingAsk: { res: ServerResponse; body: Record<string, any> } | undefined;
      const server = createServer(async (req, res) => {
        const body = await readRequestBodyJson<Record<string, any>>(req);
        if (!body) { res.writeHead(400).end(); return; }
        pendingAsk = { res, body };
      });
      await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as { port: number }).port;
      const child = spawnTsScript(
        resolve('src/minimax-runner.ts'),
        ['--mcode-bin', f.options.executable, '--cwd', f.root, '--permission', 'smart'],
        {
          env: {
            ...f.options.env,
            HOME: f.root,
            BOTMUX_SESSION_ID: 'attempt-session',
            BOTMUX_LARK_APP_ID: 'attempt-app',
            BOTMUX_CHAT_ID: 'attempt-chat',
            BOTMUX_DAEMON_IPC_PORT: String(port),
          },
        },
      ) as ChildProcessWithoutNullStreams;
      let stdout = '';
      child.stdout.on('data', chunk => { stdout += chunk.toString(); });
      const closed = new Promise<void>(r => child.once('close', () => r()));
      const finals = () => [...stdout.matchAll(/\x1b\]777;botmux:final:([A-Za-z0-9+/=]+)\x07/g)]
        .map(m => JSON.parse(Buffer.from(m[1], 'base64').toString()));
      try {
        await waitFor(() => stdout.includes('ready'));
        child.stdin.write(
          `::botmux-minimax:${Buffer.from(JSON.stringify({
            type: 'message',
            content,
            replyTurnId: 'turn-attempt-check',
            replyDispatchAttempt: 2,
          })).toString('base64')}\n`,
        );
        await waitFor(() => !!pendingAsk || finals().length > 0);
        expect(finals()).toEqual([]);
        expect(pendingAsk!.body).toMatchObject({
          sessionId: 'attempt-session',
          originTurnId: 'turn-attempt-check',
          originDispatchAttempt: 2,
          originKind: content === 'permission' ? 'native-permission' : 'native-user-input',
        });

        const answers = pendingAsk!.body.questions.map((q: { options: Array<{ key: string }> }) => [q.options[0]!.key]);
        pendingAsk!.res.setHeader('content-type', 'application/json');
        pendingAsk!.res.end(JSON.stringify({ kind: 'answered', by: 'attempt-tester', answers }));

        await waitFor(() => finals().length === 1);
        expect(finals()[0]).toMatchObject({
          turnId: 'turn-attempt-check',
          dispatchAttempt: 2,
        });
        expect(finals()[0].errorCode).toBeUndefined();
      } finally {
        child.kill('SIGTERM');
        await closed;
        await new Promise<void>(r => server.close(() => r()));
      }
    },
  );
});
