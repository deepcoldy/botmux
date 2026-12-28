import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteRunnerBackend } from '../src/adapters/backend/remote-runner-backend.js';
import type {
  RemoteRunnerBackendState,
  RemoteRunnerUsageReport,
} from '../src/adapters/backend/remote-runner-protocol.js';
import { TerminalRenderer } from '../src/utils/terminal-renderer.js';

const referenceRunner = resolve('examples/remote-runner/reference-runner.mjs');
const stalledCloseRunner = resolve('test/fixtures/remote-runner-stalled-close.mjs');
const retryableCloseRunner = resolve('test/fixtures/remote-runner-retryable-close.mjs');
const stalledReattachRunner = resolve('test/fixtures/remote-runner-stalled-reattach.mjs');
const preAckFailureRunner = resolve('test/fixtures/remote-runner-pre-ack-failure.mjs');
const outboundRunner = resolve('test/fixtures/remote-runner-outbound.mjs');
const sessionToolRunner = resolve('test/fixtures/remote-runner-session-tool.mjs');
const delayedTurnRunner = resolve('test/fixtures/remote-runner-delayed-turn.mjs');
const reviewCasesRunner = resolve('test/fixtures/remote-runner-review-cases.mjs');
const recoveredTurnRunner = resolve('test/fixtures/remote-runner-recovered-turn.mjs');
const stdinClosedRunner = resolve('test/fixtures/remote-runner-stdin-closed.mjs');
const children: RemoteRunnerBackend[] = [];

function createBackend(initialState?: RemoteRunnerBackendState): RemoteRunnerBackend {
  const backend = new RemoteRunnerBackend({ expectedProvider: 'reference' }, 'session-1', initialState);
  children.push(backend);
  return backend;
}

function spawnBackend(backend: RemoteRunnerBackend, runner = referenceRunner): void {
  backend.spawn(process.execPath, [runner], {
    cwd: process.cwd(),
    cols: 120,
    rows: 40,
    env: { ...process.env } as Record<string, string>,
  });
}

function once<T>(subscribe: (cb: (value: T) => void) => void): Promise<T> {
  return new Promise(resolveValue => subscribe(resolveValue));
}

/** After provider exit, public operations must settle in the same microtask
 * checkpoint rather than remaining pending on an abandoned startup request. */
function settleAfterExit<T>(operation: Promise<T>): Promise<T> {
  return Promise.race([
    operation,
    new Promise<never>((_resolve, reject) => {
      setImmediate(() => reject(new Error('remote operation did not settle after provider exit')));
    }),
  ]);
}

afterEach(() => {
  for (const backend of children.splice(0)) backend.kill();
});

describe('RemoteRunnerBackend', () => {
  it('handshakes, starts, streams a turn, and publishes provider-neutral state', async () => {
    const backend = createBackend();
    const ready = once<void>(cb => backend.onReady(cb));
    const states: RemoteRunnerBackendState[] = [];
    const progress: string[] = [];
    const usage: RemoteRunnerUsageReport[] = [];
    backend.onBackendState(state => states.push(state));
    backend.onUsageSnapshot(snapshot => usage.push(snapshot));
    backend.onData(data => progress.push(data));
    spawnBackend(backend);
    await ready;

    const final = once<{ text: string; turnId?: string }>(cb => {
      backend.onTurnFinal((text, turnId) => cb({ text, turnId }));
    });
    await expect(backend.submitTurn({
      turnId: 'turn-1',
      content: 'hello',
      trustedCaller: {
        requestUserOpenId: 'ou_test',
        requestUserUnionId: 'on_test_bot',
        requestLarkAppId: 'cli_test',
        senderType: 'bot',
        botOwner: {
          openId: 'ou_owner',
          unionId: 'on_owner',
          email: 'owner@bytedance.com',
          source: 'bot_config',
        },
      },
    })).resolves.toEqual({ submitted: true });

    await expect(final).resolves.toEqual({ text: 'hello', turnId: 'turn-1' });
    expect(progress.join('')).toContain('reference: hello');
    expect(states.at(-1)).toMatchObject({
      provider: 'reference',
      generation: 1,
      remoteSessionId: 'reference:session-1',
      agentThreadId: 'reference-thread:turn-1',
    });
    expect(usage).toEqual([expect.objectContaining({
      generation: 1,
      snapshot: expect.objectContaining({
        context: { usedTokens: 11, windowTokens: 1000, percentUsed: 1.1 },
        tokens: { in: 8, out: 3 },
        model: 'reference-model',
      }),
    })]);
  });

  it('returns a host-governed result for provider-requested outbound messages', async () => {
    const backend = createBackend();
    const ready = once<void>(cb => backend.onReady(cb));
    const requested: Array<{ operationId: string; content: string }> = [];
    backend.onOutboundMessage(async message => {
      requested.push({ operationId: message.operationId, content: message.content });
      return { outcome: 'delivered', messageId: 'om_reference_progress' };
    });
    spawnBackend(backend);
    await ready;

    const final = once<{ text: string; turnId?: string }>(cb => {
      backend.onTurnFinal((text, turnId) => cb({ text, turnId }));
    });
    await expect(backend.submitTurn({
      turnId: 'turn-outbound',
      content: 'request-outbound',
    })).resolves.toEqual({ submitted: true });

    await expect(final).resolves.toEqual({
      text: JSON.stringify({ outcome: 'delivered', messageId: 'om_reference_progress' }),
      turnId: 'turn-outbound',
    });
    expect(requested).toEqual([{
      operationId: 'reference-outbound-1',
      content: 'reference progress',
    }]);
  });

  it('accepts a final outbound message only after bilateral capability negotiation', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'outbound-test',
      requiredCapabilities: ['outbound_message', 'outbound_message_final'],
    }, 'session-final-outbound');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const delivery = vi.fn(async () => ({
      outcome: 'delivered' as const,
      messageId: 'om_final_outbound',
    }));
    backend.onOutboundMessage(delivery);
    spawnBackend(backend, outboundRunner);
    await ready;

    const final = once<{ text: string; turnId?: string }>(cb => {
      backend.onTurnFinal((text, turnId) => cb({ text, turnId }));
    });
    await backend.submitTurn({ turnId: 'turn-final-outbound', content: 'final-outbound' });
    await expect(final).resolves.toEqual({ text: '', turnId: 'turn-final-outbound' });
    expect(delivery).toHaveBeenCalledWith(expect.objectContaining({
      responseKind: 'final',
      mention: 'explicit',
      mentions: ['ou_target:Target'],
      content: 'final payload',
    }), {});
  });

  it('keeps the provider final when a negotiated final outbound delivery is rejected', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'outbound-test',
      requiredCapabilities: ['outbound_message', 'outbound_message_final'],
    }, 'session-final-outbound-rejected');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    backend.onOutboundMessage(async () => ({
      outcome: 'rejected',
      code: 'outbound_rejected',
      message: 'rejected for test',
    }));
    spawnBackend(backend, outboundRunner);
    await ready;

    const final = once<string>(cb => backend.onTurnFinal(cb));
    await backend.submitTurn({ turnId: 'turn-final-rejected', content: 'final-outbound' });
    const providerFinal = JSON.parse(await final) as Array<{
      operationId: string;
      result: { outcome: string; code?: string };
    }>;
    expect(providerFinal).toEqual([{
      operationId: 'final-operation',
      result: expect.objectContaining({
        outcome: 'rejected',
        code: 'outbound_rejected',
      }),
    }]);
  });

  it('rejects a final outbound message when the host did not require it', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'outbound-test',
      requiredCapabilities: ['outbound_message'],
    }, 'session-final-outbound-host-disabled');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const failures: Array<{ code: string }> = [];
    const delivery = vi.fn();
    backend.onTurnFailure(failure => failures.push(failure));
    backend.onOutboundMessage(delivery);
    spawnBackend(backend, outboundRunner);
    await ready;

    await backend.submitTurn({ turnId: 'turn-final-outbound', content: 'final-outbound' });
    await vi.waitFor(() => expect(failures).toEqual([expect.objectContaining({
      code: 'remote_runner_protocol_error',
    })]));
    expect(delivery).not.toHaveBeenCalled();
  });

  it('returns a host-governed result for a read-only session tool', async () => {
    const backend = new RemoteRunnerBackend(
      { expectedProvider: 'session-tool-test' },
      'session-tool-test',
    );
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const requested = vi.fn(async operation => ({
      outcome: 'completed' as const,
      exitCode: 0,
      stdout: JSON.stringify({ total: 1 }),
      stderr: '',
    }));
    backend.onSessionTool(requested);
    spawnBackend(backend, sessionToolRunner);
    await ready;

    const final = once<string>(cb => backend.onTurnFinal(cb));
    await expect(backend.submitTurn({
      turnId: 'turn-session-tool',
      content: 'session-tool',
    })).resolves.toEqual({ submitted: true });

    await expect(final).resolves.toBe(JSON.stringify({
      outcome: 'completed',
      exitCode: 0,
      stdout: JSON.stringify({ total: 1 }),
      stderr: '',
    }));
    expect(requested).toHaveBeenCalledWith(expect.objectContaining({
      operationId: 'session-tool-1',
      turnId: 'turn-session-tool',
      generation: 1,
      request: { tool: 'history', limit: 20, scope: 'thread', withCardJson: true },
    }));
  });

  it.each([
    ['session-no-session-tool', 'session-tool'],
    ['session-no-schedule-capability', 'schedule-tool'],
    ['session-session-tool-generation', 'future-generation'],
  ])('fails closed for session tool protocol guard %s', async (sessionId, content) => {
    const backend = new RemoteRunnerBackend(
      { expectedProvider: 'session-tool-test' },
      sessionId,
    );
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const failures: Array<{ code: string }> = [];
    const execute = vi.fn(async () => ({
      outcome: 'completed' as const,
      exitCode: 0,
      stdout: '',
      stderr: '',
    }));
    backend.onTurnFailure(failure => failures.push(failure));
    backend.onSessionTool(execute);
    spawnBackend(backend, sessionToolRunner);
    await ready;

    await backend.submitTurn({ turnId: `turn-${content}`, content });
    await vi.waitFor(() => expect(failures).toEqual([expect.objectContaining({
      code: 'remote_runner_protocol_error',
    })]));
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects a schedule session tool when the host did not require the schedule capability', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'session-tool-test',
      requiredCapabilities: [
        'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status',
        'session_tool',
      ],
    }, 'session-host-read-only');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const failures: Array<{ code: string }> = [];
    const execute = vi.fn(async () => ({
      outcome: 'completed' as const,
      exitCode: 0,
      stdout: '',
      stderr: '',
    }));
    backend.onTurnFailure(failure => failures.push(failure));
    backend.onSessionTool(execute);
    spawnBackend(backend, sessionToolRunner);
    await ready;

    await backend.submitTurn({ turnId: 'turn-schedule-tool', content: 'schedule-tool' });
    await vi.waitFor(() => expect(failures).toEqual([expect.objectContaining({
      code: 'remote_runner_protocol_error',
    })]));
    expect(execute).not.toHaveBeenCalled();
  });

  it('accepts a provider-selected schedule Actor only after bilateral capability negotiation', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'session-tool-test',
      requiredCapabilities: [
        'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status',
        'session_tool', 'session_tool_schedule', 'session_tool_schedule_actor',
      ],
    }, 'session-schedule-actor');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const execute = vi.fn(async () => ({
      outcome: 'completed' as const,
      exitCode: 0,
      stdout: '',
      stderr: '',
    }));
    backend.onSessionTool(execute);
    spawnBackend(backend, sessionToolRunner);
    await ready;

    const final = once<string>(cb => backend.onTurnFinal(cb));
    await backend.submitTurn({ turnId: 'turn-schedule-actor', content: 'schedule-actor' });
    await final;
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      controllerOpenId: 'ou_developer',
      request: { tool: 'schedule.add', schedule: '10m', prompt: 'check' },
    }));
  });

  it('accepts the negotiated schedule Actor on a structured mutation', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'session-tool-test',
      requiredCapabilities: [
        'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status',
        'session_tool', 'session_tool_schedule', 'session_tool_schedule_actor',
      ],
    }, 'session-schedule-actor-mutation');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const execute = vi.fn(async () => ({
      outcome: 'completed' as const,
      exitCode: 0,
      stdout: '',
      stderr: '',
    }));
    backend.onSessionTool(execute);
    spawnBackend(backend, sessionToolRunner);
    await ready;

    const final = once<string>(cb => backend.onTurnFinal(cb));
    await backend.submitTurn({ turnId: 'turn-schedule-actor-mutation', content: 'schedule-actor-mutate' });
    await final;
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      controllerOpenId: 'ou_developer',
      request: { tool: 'schedule.remove', taskId: 'a1b2c3d4' },
    }));
  });

  it('rejects a provider-selected schedule Actor when the host did not require it', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'session-tool-test',
      requiredCapabilities: [
        'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status',
        'session_tool', 'session_tool_schedule',
      ],
    }, 'session-schedule-actor-host-disabled');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const failures: Array<{ code: string }> = [];
    const execute = vi.fn();
    backend.onTurnFailure(failure => failures.push(failure));
    backend.onSessionTool(execute);
    spawnBackend(backend, sessionToolRunner);
    await ready;

    await backend.submitTurn({ turnId: 'turn-schedule-actor', content: 'schedule-actor' });
    await vi.waitFor(() => expect(failures).toEqual([expect.objectContaining({
      code: 'remote_runner_protocol_error',
    })]));
    expect(execute).not.toHaveBeenCalled();
  });

  it('deduplicates one outbound operation id and rejects payload conflicts', async () => {
    const backend = new RemoteRunnerBackend({ expectedProvider: 'outbound-test' }, 'session-outbound-dedupe');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const delivery = vi.fn(async () => ({
      outcome: 'delivered' as const,
      messageId: 'om_deduped',
    }));
    backend.onOutboundMessage(delivery);
    spawnBackend(backend, outboundRunner);
    await ready;

    const duplicateFinal = once<string>(cb => backend.onTurnFinal(cb));
    await backend.submitTurn({ turnId: 'turn-duplicate', content: 'duplicate' });
    const duplicateResults = JSON.parse(await duplicateFinal) as Array<{ result: { outcome: string } }>;
    expect(duplicateResults.map(item => item.result.outcome)).toEqual(['delivered', 'delivered']);
    expect(delivery).toHaveBeenCalledTimes(1);

    const conflictFinal = once<string>(cb => backend.onTurnFinal(cb));
    await backend.submitTurn({ turnId: 'turn-conflict', content: 'conflict' });
    const conflictResults = JSON.parse(await conflictFinal) as Array<{ result: { outcome: string; code?: string } }>;
    expect(conflictResults.map(item => item.result.outcome).sort()).toEqual(['delivered', 'rejected']);
    expect(conflictResults).toContainEqual(expect.objectContaining({
      result: expect.objectContaining({ code: 'operation_id_conflict' }),
    }));
    expect(delivery).toHaveBeenCalledTimes(2);

    const mentionConflictFinal = once<string>(cb => backend.onTurnFinal(cb));
    await backend.submitTurn({ turnId: 'turn-mention-conflict', content: 'mention-conflict' });
    const mentionConflictResults = JSON.parse(await mentionConflictFinal) as Array<{
      result: { outcome: string; code?: string };
    }>;
    expect(mentionConflictResults.map(item => item.result.outcome).sort())
      .toEqual(['delivered', 'rejected']);
    expect(mentionConflictResults).toContainEqual(expect.objectContaining({
      result: expect.objectContaining({ code: 'operation_id_conflict' }),
    }));
    expect(delivery).toHaveBeenCalledTimes(3);
  });

  it('delivers more than ten outbound messages including images in one turn', async () => {
    const backend = new RemoteRunnerBackend({ expectedProvider: 'outbound-test' }, 'session-outbound-long-turn');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const delivery = vi.fn(async message => ({
      outcome: 'delivered' as const,
      messageId: `om_${message.operationId}`,
    }));
    backend.onOutboundMessage(delivery);
    spawnBackend(backend, outboundRunner);
    await ready;

    const final = once<string>(cb => backend.onTurnFinal(cb));
    await backend.submitTurn({ turnId: 'turn-long', content: 'long-turn' });
    const results = JSON.parse(await final);
    expect(delivery).toHaveBeenCalledTimes(15);
    expect(results).toEqual(Array.from({ length: 15 }, (_, index) => ({
      operationId: `operation-${index}`,
      result: { outcome: 'delivered', messageId: `om_operation-${index}` },
    })));
    for (let index = 0; index < 15; index++) {
      expect(delivery).toHaveBeenNthCalledWith(index + 1, expect.objectContaining({
        turnId: 'turn-long',
        operationId: `operation-${index}`,
        content: `payload ${index}`,
        ...(index >= 10 ? {
          images: [expect.objectContaining({ name: `proof-${index}.png`, mimeType: 'image/png' })],
        } : {}),
      }), {});
    }
  });

  it('projects remote terminal snapshots and forwards input and resize', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'reference',
      requiredCapabilities: [
        'start', 'resume', 'turn', 'cancel', 'detach', 'status',
        'terminal_screen', 'terminal_input', 'terminal_resize',
      ],
    }, 'session-terminal');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const output: string[] = [];
    const snapshots: string[] = [];
    backend.onData(data => output.push(data));
    backend.onScreenResync(snapshot => snapshots.push(snapshot));
    spawnBackend(backend);
    await ready;

    const initialDeadline = Date.now() + 3_000;
    while (!backend.captureCurrentScreen().includes('reference runner ready')
      && Date.now() < initialDeadline) {
      await new Promise(resolveDelay => setTimeout(resolveDelay, 10));
    }
    expect(backend.captureCurrentScreen()).toContain('reference runner ready');
    expect(backend.captureCurrentScreen()).toContain('ready\r\nline two');
    expect(backend.write('typed remotely')).toBe(true);
    backend.resize(132, 48);

    const deadline = Date.now() + 3_000;
    while ((!backend.captureCurrentScreen().includes('typed remotely')
      || backend.getPaneSize()?.cols !== 132) && Date.now() < deadline) {
      await new Promise(resolveDelay => setTimeout(resolveDelay, 10));
    }
    expect(backend.captureCurrentScreen()).toContain('typed remotely');
    expect(backend.getPaneSize()).toEqual({ cols: 132, rows: 48 });
    expect(snapshots).toContain('reference runner ready\r\nline two');
    expect(snapshots.at(-1)).toContain('typed remotely');
    expect(output.join('')).not.toContain('\u001b[2J\u001b[H');
    expect(output.join('')).not.toContain('ready\r\nline two');
  });

  it('normalizes provider progress newlines to PTY CRLF across event boundaries', async () => {
    const backend = new RemoteRunnerBackend(
      { expectedProvider: 'review-cases' },
      'session-progress-newlines',
    );
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const output: string[] = [];
    backend.onData(data => output.push(data));
    spawnBackend(backend, reviewCasesRunner);
    await ready;

    const final = once<string>(cb => backend.onTurnFinal(cb));
    await expect(backend.submitTurn({
      turnId: 'turn-progress-newlines',
      content: 'progress-newlines',
    })).resolves.toEqual({ submitted: true });
    await expect(final).resolves.toBe('done');

    expect(output).toEqual([
      'line one\r\nline two\r\nline three\r',
      '\nline four',
    ]);
    expect(output.join('')).toBe('line one\r\nline two\r\nline three\r\nline four');
    expect(backend.captureCurrentScreen()).toBe(output.join(''));

    const renderer = new TerminalRenderer(80, 10);
    try {
      await renderer.writeAndFlush(output.join(''));
      expect(renderer.rawSnapshot({ preserveFormatting: true }))
        .toBe('line one\nline two\nline three\nline four');
    } finally {
      renderer.dispose();
    }
  });

  it('resumes an existing state instead of creating a fresh remote lineage', async () => {
    const initialState: RemoteRunnerBackendState = {
      version: 1,
      provider: 'reference',
      generation: 7,
      remoteSessionId: 'reference:old',
      agentThreadId: 'reference-thread:old',
      providerState: { runtimeSubpath: 'sessions/one' },
    };
    const backend = createBackend(initialState);
    const ready = once<void>(cb => backend.onReady(cb));
    spawnBackend(backend);
    await ready;
    expect(backend.getBackendState()).toEqual(initialState);
  });

  it('reattaches a provider-owned turn without submitting its prompt again', async () => {
    const initialState: RemoteRunnerBackendState = {
      version: 1,
      provider: 'recovered-test',
      generation: 7,
      remoteSessionId: 'tae-session-existing',
      agentThreadId: 'thread-existing',
    };
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'recovered-test',
      requiredCapabilities: [
        'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status', 'turn_recovery',
      ],
    }, 'session-recovered', initialState);
    children.push(backend);
    const recovered = once<{ turnId: string; dispatchAttempt?: number }>(cb => {
      backend.onTurnRecovered?.(turn => cb(turn));
    });
    const progress: string[] = [];
    backend.onData(data => progress.push(data));
    const final = once<{ text: string; turnId?: string }>(cb => {
      backend.onTurnFinal((text, turnId) => cb({ text, turnId }));
    });
    const ready = once<void>(cb => backend.onReady(cb));
    spawnBackend(backend, recoveredTurnRunner);

    await ready;
    await expect(recovered).resolves.toMatchObject({
      turnId: 'turn-survived',
      dispatchAttempt: 4,
    });
    expect(backend.setRecoveredTurnHostContext('turn-survived', {})).toBe(true);
    expect(progress.join('')).toContain('recovered progress');
    await expect(backend.submitTurn({ turnId: 'turn-new', content: 'must not run' }))
      .resolves.toMatchObject({ submitted: false });
    await expect(final).resolves.toEqual({
      text: 'recovered final',
      turnId: 'turn-survived',
    });
  });

  it('requires an explicit closed-session rebuild to advance the remote generation', async () => {
    const initialState: RemoteRunnerBackendState = {
      version: 1,
      provider: 'reference',
      generation: 7,
      remoteSessionId: 'reference:cancelled',
      agentThreadId: 'reference-thread:old',
    };
    const backend = createBackend(initialState);
    const transitions: string[] = [];
    backend.onBackendState(state => transitions.push(`state:${state.generation}`));
    backend.onScreenResync(() => transitions.push(`screen:${backend.getBackendState()?.generation}`));
    backend.spawn(process.execPath, [referenceRunner], {
      cwd: process.cwd(),
      cols: 120,
      rows: 40,
      env: { ...process.env } as Record<string, string>,
      remoteResumeMode: 'rebuild',
    });
    await backend.waitUntilReady();

    expect(backend.getBackendState()).toMatchObject({
      generation: 8,
      remoteSessionId: 'reference:session-1:generation-8',
      agentThreadId: 'reference-thread:old',
    });
    expect(transitions).toEqual(['state:7', 'state:8', 'screen:8']);
  });

  it('fails closed when a rebuild provider reports the cancelled generation as ready', async () => {
    const initialState: RemoteRunnerBackendState = {
      version: 1,
      provider: 'review-cases',
      generation: 7,
      remoteSessionId: 'review-cases:cancelled',
    };
    const backend = new RemoteRunnerBackend({ expectedProvider: 'review-cases' }, 'session-stale-rebuild', initialState);
    children.push(backend);
    const exited = once<void>(cb => backend.onExit(() => cb()));
    backend.spawn(process.execPath, [reviewCasesRunner], {
      cwd: process.cwd(),
      cols: 120,
      rows: 40,
      env: { ...process.env } as Record<string, string>,
      remoteResumeMode: 'rebuild',
    });

    await exited;
    await expect(settleAfterExit(backend.waitUntilReady())).rejects.toThrow(/rebuild did not advance/);
    await expect(settleAfterExit(backend.submitTurn({
      turnId: 'turn-after-stale-rebuild',
      content: 'must stay fenced',
    }))).resolves.toMatchObject({ submitted: false, submissionDisposition: 'untouched' });
    await expect(settleAfterExit(backend.destroySession())).resolves.toMatchObject({
      ok: false,
      recovery: 'uncertain',
      admission: 'fenced',
    });
    expect(backend.getBackendState()).toEqual(initialState);
  });

  it('settles a rebuild startup failure when state publication throws', async () => {
    const backend = createBackend({
      version: 1,
      provider: 'reference',
      generation: 7,
      remoteSessionId: 'reference:cancelled',
    });
    const exited = once<void>(cb => backend.onExit(() => cb()));
    const snapshots: string[] = [];
    backend.onBackendState(state => {
      if (state.generation === 8) throw new Error('simulated state publication failure');
    });
    backend.onScreenResync(snapshot => snapshots.push(snapshot));
    backend.spawn(process.execPath, [referenceRunner], {
      cwd: process.cwd(),
      cols: 120,
      rows: 40,
      env: { ...process.env } as Record<string, string>,
      remoteResumeMode: 'rebuild',
    });

    await exited;
    await expect(settleAfterExit(backend.waitUntilReady())).rejects.toThrow(/state publication failure/);
    expect(snapshots).toEqual([]);
  });

  it('confirms provider cancellation before reporting a successful close', async () => {
    const backend = createBackend();
    const ready = once<void>(cb => backend.onReady(cb));
    spawnBackend(backend);
    await ready;
    await expect(backend.destroySession()).resolves.toMatchObject({ ok: true });
    backend.commitDestroySession();
  });

  it('drains a completed turn and confirms detach without cancelling state', async () => {
    const backend = createBackend();
    const ready = once<void>(cb => backend.onReady(cb));
    const final = once<{ text: string }>(cb => backend.onTurnFinal(text => cb({ text })));
    spawnBackend(backend);
    await ready;
    await backend.submitTurn({ turnId: 'turn-detach', content: 'keep me' });
    await final;
    await expect(backend.prepareShutdownDetach()).resolves.toMatchObject({
      ok: true,
      taskId: null,
    });
    backend.commitShutdownDetach();
  });

  it('lets the shutdown drain deadline outlive the ordinary operation timeout', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'delayed-turn',
      operationTimeoutMs: 100,
    }, 'session-delayed-turn');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    spawnBackend(backend, delayedTurnRunner);
    await ready;

    await expect(backend.submitTurn({ turnId: 'turn-delayed', content: 'wait' }))
      .resolves.toEqual({ submitted: true });
    await expect(backend.prepareShutdownDetach(1_000)).resolves.toEqual({
      ok: true,
      taskId: null,
    });
    backend.commitShutdownDetach();
  });

  it('reattaches the provider before restoring admission after an aborted detach', async () => {
    const backend = createBackend();
    const ready = once<void>(cb => backend.onReady(cb));
    spawnBackend(backend);
    await ready;

    await expect(backend.prepareShutdownDetach()).resolves.toMatchObject({ ok: true });
    await expect(backend.abortShutdownDetach()).resolves.toEqual({ ok: true, taskId: null });

    const final = once<{ text: string }>(cb => backend.onTurnFinal(text => cb({ text })));
    await expect(backend.submitTurn({ turnId: 'turn-after-abort', content: 'still live' }))
      .resolves.toEqual({ submitted: true });
    await expect(final).resolves.toEqual({ text: 'still live' });
  });

  it('refuses transactional detach before touching a provider without reattach', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'stalled-close',
      requiredCapabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'status'],
      operationTimeoutMs: 100,
    }, 'session-no-reattach');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    spawnBackend(backend, stalledCloseRunner);
    await ready;

    await expect(backend.prepareShutdownDetach()).resolves.toEqual({
      ok: false,
      taskId: null,
      error: 'remote runner does not support transactional detach',
    });
    await expect(backend.abortShutdownDetach()).resolves.toEqual({ ok: true, taskId: null });
  });

  it('keeps admission fenced when provider reattach is not acknowledged', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'stalled-reattach',
      operationTimeoutMs: 100,
    }, 'session-stalled-reattach');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    spawnBackend(backend, stalledReattachRunner);
    await ready;

    await expect(backend.prepareShutdownDetach()).resolves.toMatchObject({ ok: true });
    await expect(backend.abortShutdownDetach()).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('reattach timed out'),
    });
    await expect(backend.submitTurn({ turnId: 'turn-must-stay-fenced', content: 'blocked' }))
      .resolves.toMatchObject({ submitted: false, submissionDisposition: 'untouched' });
  });

  it('fails closed when persisted state belongs to another provider', () => {
    expect(() => new RemoteRunnerBackend({ expectedProvider: 'reference' }, 'session-1', {
      version: 1,
      provider: 'other',
      generation: 1,
    })).toThrow(/does not match/);
  });

  it('keeps admission fenced when cancellation has no confirmed outcome', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'stalled-close',
      requiredCapabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'status'],
      operationTimeoutMs: 100,
    }, 'session-stalled');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    backend.spawn(process.execPath, [stalledCloseRunner], {
      cwd: process.cwd(),
      cols: 120,
      rows: 40,
      env: { ...process.env } as Record<string, string>,
    });
    await ready;

    await expect(backend.destroySession()).resolves.toMatchObject({
      ok: false,
      recovery: 'uncertain',
      admission: 'fenced',
    });
    await expect(backend.abortDestroySession()).resolves.toEqual({
      admissionRestored: false,
      reason: 'remote runner close outcome is not reversible',
    });
  });

  it('preserves a provider-proven retryable close and restores admission', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'retryable-close',
      operationTimeoutMs: 100,
    }, 'session-retryable-close');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    spawnBackend(backend, retryableCloseRunner);
    await ready;

    await expect(backend.destroySession()).resolves.toEqual({
      ok: false,
      error: 'remote_close_not_applied: remote target remains live',
      recovery: 'retryable',
      admission: 'restorable',
    });
    await expect(backend.abortDestroySession()).resolves.toEqual({
      admissionRestored: true,
    });

    const final = once<string>(cb => backend.onTurnFinal(cb));
    await expect(backend.submitTurn({ turnId: 'turn-after-retryable-close', content: 'still live' }))
      .resolves.toEqual({ submitted: true });
    await expect(final).resolves.toBe('still live');
  });

  it('classifies a missing turn ACK as ambiguous and retires the provider', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'stalled-close',
      requiredCapabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'status'],
      operationTimeoutMs: 100,
    }, 'session-stalled-turn');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const failure = once<{ status: string; turnId: string }>(cb => {
      backend.onTurnFailure(value => cb(value));
    });
    spawnBackend(backend, stalledCloseRunner);
    await ready;

    await expect(backend.submitTurn({
      turnId: 'turn-stalled',
      content: 'may have crossed the pipe',
    })).resolves.toMatchObject({
      submitted: false,
      submissionDisposition: 'dirty_unknown',
    });
    await expect(failure).resolves.toMatchObject({
      turnId: 'turn-stalled',
      status: 'ambiguous',
    });
  });

  it('fails a turn the provider can no longer read without crashing the host process', async () => {
    const escaped: unknown[] = [];
    const onUncaught = (error: unknown) => escaped.push(error);
    process.on('uncaughtException', onUncaught);
    try {
      const backend = new RemoteRunnerBackend({
        expectedProvider: 'stdin-closed',
        requiredCapabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'status'],
      }, 'session-stdin-closed');
      children.push(backend);
      const ready = once<void>(cb => backend.onReady(cb));
      const failure = once<{ status: string; turnId: string }>(cb => {
        backend.onTurnFailure(value => cb(value));
      });
      const exited = once<void>(cb => backend.onExit(() => cb()));
      spawnBackend(backend, stdinClosedRunner);
      await ready;

      // The provider closed its stdin before reporting ready, so the turn hits
      // a pipe nobody reads: EPIPE. The write callback fails the turn, but the
      // stream also emits 'error'; without a listener that is thrown at process
      // level. Bun only reports EPIPE for writes the pipe buffer cannot absorb,
      // so the turn is made larger than that.
      await expect(backend.submitTurn({
        turnId: 'turn-stdin-closed',
        content: 'x'.repeat(256 * 1024),
      })).resolves.toMatchObject({
        submitted: false,
        submissionDisposition: 'dirty_unknown',
      });
      await expect(failure).resolves.toMatchObject({
        turnId: 'turn-stdin-closed',
        status: 'ambiguous',
      });
      await exited;
      expect(escaped).toEqual([]);
    } finally {
      process.removeListener('uncaughtException', onUncaught);
    }
  });

  it('correlates a provider failure before the busy ACK and keeps the generation usable', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'pre-ack-failure',
      operationTimeoutMs: 100,
    }, 'session-pre-ack-failure');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const failures: Array<{ turnId: string; code: string; status: string }> = [];
    const order: string[] = [];
    backend.onTurnFailure(failure => {
      failures.push(failure);
      order.push('failure');
    });
    spawnBackend(backend, preAckFailureRunner);
    await ready;

    await expect(backend.submitTurn({ turnId: 'turn-rejected', content: 'reject me' }))
      .resolves.toEqual({ submitted: true });
    order.push('submitted');
    await vi.waitFor(() => expect(failures).toEqual([expect.objectContaining({
      turnId: 'turn-rejected',
      code: 'provider_rejected',
      status: 'failed',
    })]));
    expect(order).toEqual(['submitted', 'failure']);

    const final = once<{ text: string }>(cb => backend.onTurnFinal(text => cb({ text })));
    await expect(backend.submitTurn({ turnId: 'turn-recovered', content: 'continue' }))
      .resolves.toEqual({ submitted: true });
    await expect(final).resolves.toEqual({ text: 'recovered' });
  });

  it.each(['post-ack-failure-both', 'post-ack-failure-turn'])(
    'delivers an acknowledged %s as the provider terminal failure',
    async content => {
      const backend = new RemoteRunnerBackend({ expectedProvider: 'review-cases' }, `session-${content}`);
      children.push(backend);
      const ready = once<void>(cb => backend.onReady(cb));
      const failures: Array<{ turnId: string; code: string }> = [];
      backend.onTurnFailure(failure => failures.push(failure));
      spawnBackend(backend, reviewCasesRunner);
      await ready;

      await expect(backend.submitTurn({ turnId: `turn-${content}`, content }))
        .resolves.toEqual({ submitted: true });
      await vi.waitFor(() => expect(failures).toEqual([expect.objectContaining({
        turnId: `turn-${content}`,
        code: 'provider_failed',
      })]));
    },
  );

  it('rejects a post-ACK failure that omits turnId', async () => {
    const backend = new RemoteRunnerBackend({ expectedProvider: 'review-cases' }, 'session-request-only');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const failures: Array<{ code: string }> = [];
    backend.onTurnFailure(failure => failures.push(failure));
    spawnBackend(backend, reviewCasesRunner);
    await ready;

    await expect(backend.submitTurn({ turnId: 'turn-request-only', content: 'post-ack-failure-request' }))
      .resolves.toEqual({ submitted: true });
    await vi.waitFor(() => expect(failures).toEqual([expect.objectContaining({
      code: 'remote_runner_protocol_error',
    })]));
  });

  it.each(['pre-busy-progress', 'pre-busy-outbound', 'pre-busy-final'])(
    'fails closed on %s before the provider accepts the turn',
    async content => {
      const backend = new RemoteRunnerBackend({ expectedProvider: 'review-cases' }, `session-${content}`);
      children.push(backend);
      const ready = once<void>(cb => backend.onReady(cb));
      const progress: string[] = [];
      const outbound = vi.fn(async () => ({ outcome: 'delivered' as const, messageId: 'om_too_early' }));
      const failures: Array<{ code: string }> = [];
      backend.onData(value => progress.push(value));
      backend.onOutboundMessage(outbound);
      backend.onTurnFailure(failure => failures.push(failure));
      spawnBackend(backend, reviewCasesRunner);
      await ready;

      await expect(backend.submitTurn({ turnId: `turn-${content}`, content }))
        .resolves.toMatchObject({ submitted: false, submissionDisposition: 'dirty_unknown' });
      await vi.waitFor(() => expect(failures).toEqual([expect.objectContaining({
        code: 'remote_runner_protocol_error',
      })]));
      expect(progress).toEqual([]);
      expect(outbound).not.toHaveBeenCalled();
    },
  );

  it('fences duplicate, stale, and future terminal snapshots', async () => {
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'review-cases',
      requiredCapabilities: [
        'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status', 'terminal_screen',
      ],
    }, 'session-screen-fences');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const failures: Array<{ code: string }> = [];
    backend.onTurnFailure(failure => failures.push(failure));
    spawnBackend(backend, reviewCasesRunner);
    await ready;

    let final = once<string>(cb => backend.onTurnFinal(cb));
    await backend.submitTurn({ turnId: 'turn-sequence', content: 'screen-sequence' });
    await final;
    expect(backend.captureCurrentScreen()).toBe('fresh');

    final = once<string>(cb => backend.onTurnFinal(cb));
    await backend.submitTurn({ turnId: 'turn-stale', content: 'screen-stale-generation' });
    await final;
    expect(backend.captureCurrentScreen()).toBe('fresh');

    await backend.submitTurn({ turnId: 'turn-future', content: 'screen-future-generation' });
    await vi.waitFor(() => expect(failures).toEqual([expect.objectContaining({
      code: 'remote_runner_protocol_error',
    })]));
  });

  it('fails closed when final usage belongs to a future generation', async () => {
    const backend = new RemoteRunnerBackend({ expectedProvider: 'review-cases' }, 'session-usage-fence');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const usage: RemoteRunnerUsageReport[] = [];
    const failures: Array<{ code: string }> = [];
    backend.onUsageSnapshot(value => usage.push(value));
    backend.onTurnFailure(failure => failures.push(failure));
    spawnBackend(backend, reviewCasesRunner);
    await ready;

    await backend.submitTurn({ turnId: 'turn-usage', content: 'usage-future-generation' });
    await vi.waitFor(() => expect(failures).toEqual([expect.objectContaining({
      code: 'remote_runner_protocol_error',
    })]));
    expect(usage).toEqual([]);
  });

  it.each([
    ['session-no-outbound', 'unadvertised-outbound'],
    ['session-no-explicit', 'unadvertised-explicit-mention'],
    ['session-outbound-generation', 'outbound-future-generation'],
    ['session-final-before-result', 'final-before-result'],
  ])('fails closed for outbound protocol guard %s', async (sessionId, content) => {
    const backend = new RemoteRunnerBackend({ expectedProvider: 'review-cases' }, sessionId);
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const failures: Array<{ code: string }> = [];
    const delivery = vi.fn(() => new Promise<never>(() => {}));
    backend.onTurnFailure(failure => failures.push(failure));
    backend.onOutboundMessage(delivery);
    spawnBackend(backend, reviewCasesRunner);
    await ready;

    await backend.submitTurn({ turnId: `turn-${content}`, content });
    await vi.waitFor(() => expect(failures).toEqual([expect.objectContaining({
      code: 'remote_runner_protocol_error',
    })]));
    if (content !== 'final-before-result') expect(delivery).not.toHaveBeenCalled();
  });

  it('keeps outbound result accounting scoped to its originating turn', async () => {
    const backend = new RemoteRunnerBackend({ expectedProvider: 'review-cases' }, 'session-cross-turn');
    children.push(backend);
    const ready = once<void>(cb => backend.onReady(cb));
    const resolvers = new Map<string, (value: { outcome: 'delivered'; messageId: string }) => void>();
    const failures: Array<{ turnId: string; code: string }> = [];
    const finals: string[] = [];
    backend.onOutboundMessage(message => new Promise(resolveValue => {
      resolvers.set(message.operationId, resolveValue);
    }));
    backend.onTurnFailure(failure => failures.push(failure));
    backend.onTurnFinal(text => finals.push(text));
    spawnBackend(backend, reviewCasesRunner);
    await ready;

    await backend.submitTurn({ turnId: 'turn-old', content: 'cross-turn-one' });
    await vi.waitFor(() => expect(failures).toContainEqual(expect.objectContaining({ code: 'first_failed' })));
    await backend.submitTurn({ turnId: 'turn-new', content: 'cross-turn-two' });
    await vi.waitFor(() => expect(resolvers.has('new-operation')).toBe(true));
    resolvers.get('old-operation')?.({ outcome: 'delivered', messageId: 'om_old' });

    await vi.waitFor(() => expect(failures).toContainEqual(expect.objectContaining({
      turnId: 'turn-new',
      code: 'remote_runner_protocol_error',
    })));
    expect(finals).toEqual([]);
  });
});

describe('reference provider delegated adopt/detach contract', () => {
  it('lists, binds, unbinds and resumes providerState without protocol cancel/detach', async () => {
    const backend = createBackend();
    const states: RemoteRunnerBackendState[] = [];
    backend.onBackendState(state => states.push(structuredClone(state)));
    const ready = once<void>(cb => backend.onReady(cb));
    spawnBackend(backend);
    await ready;
    const caller = { requestUserOpenId: 'ou_operator', requestLarkAppId: 'cli_remote', senderType: 'user' as const };
    async function turn(target: RemoteRunnerBackend, turnId: string, content: string) {
      const final = once<string>(cb => target.onTurnFinal(text => cb(text)));
      expect(await target.submitTurn({ turnId, content, trustedCaller: caller })).toEqual({ submitted: true });
      return await final;
    }
    expect(await turn(backend, 'list', '/adopt')).toContain('/adopt reference-thread:alpha');
    expect(states.at(-1)?.agentThreadId).toBeUndefined();
    expect(states.at(-1)?.providerState?.adoptCandidates).toEqual(['reference-thread:alpha', 'reference-thread:beta']);
    await turn(backend, 'bind-alpha', '/ADOPT  reference-thread:alpha');
    expect(states.at(-1)?.agentThreadId).toBe('reference-thread:alpha');
    const bound = structuredClone(states.at(-1)!);
    backend.kill();

    const restored = createBackend(bound);
    restored.onBackendState(state => states.push(structuredClone(state)));
    const resumed = once<void>(cb => restored.onReady(cb));
    spawnBackend(restored);
    await resumed;
    expect(states.at(-1)).toEqual(bound);
    expect(await turn(restored, 'unbind', '/DISCONNECT')).toContain('source agent preserved');
    expect(states.at(-1)).not.toHaveProperty('agentThreadId');
    expect(states.at(-1)?.remoteSessionId).toBe(bound.remoteSessionId);
    expect(states.at(-1)?.generation).toBe(bound.generation);
    expect(await turn(restored, 'unbind-again', '/detach')).toContain('No agent session is bound');
    await turn(restored, 'bind-beta', '/adopt reference-thread:beta');
    expect(states.at(-1)?.agentThreadId).toBe('reference-thread:beta');
  });
});
