import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createArkLoopAdapter, toArkLoopModelCapabilities } from '../src/adapters/cli/arkloop.js';
import { CLI_DISPLAY_NAMES } from '../src/adapters/cli/display-names.js';
import { createCliAdapterSync, rawCliExecutable, resolveCliName } from '../src/adapters/cli/registry.js';
import { backendCliCompatibilityError } from '../src/adapters/backend/capabilities.js';
import { CLI_ID_CHOICES, resolveCliId } from '../src/setup/bot-config-editor.js';
import { botAcceptsLaunchModel } from '../src/core/launch-model-capability.js';
import { cliHasNoRawPassthroughSurface } from '../src/core/passthrough-commands.js';
import { hasAppRunnerOscControlChannel } from '../src/services/turn-terminal-capability.js';
import { runnerFinalOutcome } from '../src/services/runner-final-outcome.js';
import { isConfigurableReasoningCliId, reasoningEffortsForCliModel } from '../src/services/codex-reasoning-effort.js';
import {
  ArkLoopTurnAccumulator,
  buildArkLoopAcpArgs,
  extractAcpConfigOptionValues,
  isInsideOuterBotmuxSandbox,
  mapEffortToArkLoopAcp,
  parseArkLoopModelsCatalog,
  pickAllowPermissionOptionId,
  pickRejectPermissionOptionId,
  resolveArkLoopRunnerTimeoutMs,
} from '../src/arkloop-protocol.js';
import { RunnerControlDecoder } from '../src/adapters/cli/runner-control-channel.js';
import { MinimaxFinalReceiver } from '../src/services/minimax-final-control.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeArkLoopBin(dir: string): string {
  const binPath = join(dir, 'fake-arkloop');
  const script = `#!/usr/bin/env node
const readline = require('node:readline');
const args = process.argv.slice(2);

if (args[0] === 'models' && args.includes('--json')) {
  process.stdout.write(JSON.stringify({
    models: [
      { id: 'doubao-seed-evolving', label: 'Doubao Seed Evolving', reasoningEfforts: ['low', 'high', 'max', 'none'], defaultReasoningEffort: 'high' },
      { id: 'gpt-6.2-astra', label: 'GPT 6.2 Astra', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultReasoningEffort: 'medium' },
    ],
  }) + '\\n');
  process.exit(0);
}

if (args[0] === 'acp' || args[0] === 'ma-acp') {
  const rl = readline.createInterface({ input: process.stdin });
  let currentModel = 'doubao-seed-evolving';
  let currentEffort = 'high';
  let activePromptId = null;
  let activeSessionId = 'sesn-fake-1';
  let pendingPermPromptId = null;

  function send(obj) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
  }

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);

    // Handle response to server->client session/request_permission
    if (msg.id === 9001 && msg.method === undefined && pendingPermPromptId !== null) {
      const pid = pendingPermPromptId;
      pendingPermPromptId = null;
      const outcome = msg.result?.outcome || {};
      const decision = outcome.outcome === 'selected' ? outcome.optionId : outcome.outcome;
      send({
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: \`perm=\${decision};args=\${args.join(',')}\` },
          },
        },
      });
      send({ id: pid, result: { stopReason: 'end_turn' } });
      return;
    }

    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'arkloop-fake', version: '0.9.1' } } });
      return;
    }
    if (msg.method === 'session/new' || msg.method === 'session/resume') {
      const sessionId = msg.params?.sessionId || 'sesn-fake-1';
      activeSessionId = sessionId;
      send({
        id: msg.id,
        result: {
          sessionId,
          configOptions: [
            { id: 'model', category: 'model', currentValue: currentModel, options: [{ value: 'doubao-seed-evolving' }, { value: 'gpt-6.2-astra' }] },
            { id: 'reasoning_effort', category: 'thought_level', currentValue: currentEffort, options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] },
          ],
        },
      });
      return;
    }
    if (msg.method === 'session/set_config_option') {
      if (msg.params?.configId === 'model') currentModel = msg.params.value;
      if (msg.params?.configId === 'reasoning_effort') currentEffort = msg.params.value;
      send({ id: msg.id, result: { configOptions: [] } });
      return;
    }
    if (msg.method === 'session/cancel') {
      if (activePromptId !== null) {
        const pid = activePromptId;
        activePromptId = null;
        send({
          method: 'session/update',
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'CANCEL_ACK_VIA_ACP' },
            },
          },
        });
        send({ id: pid, result: { stopReason: 'cancelled' } });
      }
      return;
    }
    if (msg.method === 'session/prompt') {
      const blocks = msg.params?.prompt || [];
      const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\\n');
      const imgCount = blocks.filter(b => b.type === 'image').length;
      if (text.includes('SLOW_CANCEL')) {
        activePromptId = msg.id;
        return;
      }
      if (text.includes('ASK_PERMISSION')) {
        pendingPermPromptId = msg.id;
        send({
          id: 9001,
          method: 'session/request_permission',
          params: {
            sessionId: msg.params.sessionId,
            options: [
              { kind: 'allow_once', optionId: 'allow_once', name: 'Allow once' },
              { kind: 'reject_once', optionId: 'reject_once', name: 'Reject once' },
            ],
          },
        });
        return;
      }
      if (text.includes('LARGE_RESPONSE')) {
        send({
          method: 'session/update',
          params: {
            sessionId: msg.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: ('乙' + String.fromCharCode(0)).repeat(800_000) },
            },
          },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }
      send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'read_file' } } });
      send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' } } });
      send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: \`reply(\${currentModel}/\${currentEffort}/img=\${imgCount}): \${text}\` } } } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
  });
}
`;
  writeFileSync(binPath, script, 'utf8');
  chmodSync(binPath, 0o755);
  return binPath;
}

describe('arkloop-protocol pure helpers', () => {
  it('parses arkloop models --json into normalized model entries and BotMux capabilities', () => {
    const raw = JSON.stringify({
      models: [
        {
          id: 'gpt-6.2-astra',
          label: 'GPT 6.2 Astra',
          family: 'codex_gpt',
          reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultReasoningEffort: 'medium',
        },
        {
          id: 'doubao-seed-evolving',
          family: 'seed',
          reasoningEfforts: ['low', 'high', 'max', 'none'],
          defaultReasoningEffort: 'high',
        },
      ],
    });
    const parsed = parseArkLoopModelsCatalog(raw);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({
      id: 'gpt-6.2-astra',
      label: 'GPT 6.2 Astra',
      family: 'codex_gpt',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultReasoningEffort: 'medium',
    });
    expect(parsed[1].reasoningEfforts).toEqual(['low', 'high', 'max', 'none']);

    const caps = toArkLoopModelCapabilities(parsed);
    expect(caps[0].slug).toBe('gpt-6.2-astra');
    expect(caps[0].displayName).toBe('GPT 6.2 Astra');
    expect(caps[0].reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(caps[0].defaultReasoningEffort).toBe('medium');
    expect(caps[1].reasoningEfforts).toEqual(['low', 'high', 'max']);
  });

  it('maps BotMux reasoning efforts against offered ACP values', () => {
    expect(mapEffortToArkLoopAcp('medium', ['low', 'medium', 'high', 'xhigh'])).toBe('medium');
    expect(mapEffortToArkLoopAcp('xhigh', ['low', 'medium', 'high', 'xhigh', 'max'])).toBe('xhigh');
    expect(mapEffortToArkLoopAcp('xhigh', ['low', 'high', 'max', 'none'])).toBe('max');
    expect(mapEffortToArkLoopAcp('medium', ['low', 'high', 'max'])).toBe('high');
    expect(mapEffortToArkLoopAcp('minimal', ['low', 'high'])).toBe('low');
  });

  it('builds arkloop acp launch args cleanly for local, MA, nested-sandbox, and disableCliBypass modes', () => {
    expect(buildArkLoopAcpArgs({ model: 'gpt-6.2-astra' })).toEqual(['acp', '-m', 'gpt-6.2-astra', '--yolo']);
    expect(buildArkLoopAcpArgs({ model: 'auto', disableNestedSandbox: true })).toEqual([
      'acp',
      '--dangerously-bypass-approvals-and-sandbox',
    ]);
    expect(buildArkLoopAcpArgs({ model: 'gpt-6.2-astra', disableCliBypass: true })).toEqual([
      'acp',
      '-m',
      'gpt-6.2-astra',
    ]);
    expect(buildArkLoopAcpArgs({ model: 'gpt-6.2-astra', disableNestedSandbox: true, disableCliBypass: true })).toEqual([
      'acp',
      '-m',
      'gpt-6.2-astra',
    ]);
    expect(buildArkLoopAcpArgs({ ma: true, extraArgs: ['--safe'] })).toEqual(['ma-acp', '--yolo', '--safe']);
    expect(buildArkLoopAcpArgs({
      disableCliBypass: true,
      extraArgs: ['--yolo', '--dangerously-bypass-approvals-and-sandbox'],
    })).toEqual(['acp']);
  });

  it('detects outer BotMux file sandbox only from the actual child context', () => {
    expect(isInsideOuterBotmuxSandbox({})).toBe(false);
    expect(isInsideOuterBotmuxSandbox({ BOTMUX_SEND_RELAY: '/tmp/botmux-relay-outbox' })).toBe(true);
    expect(isInsideOuterBotmuxSandbox({ ARKLOOP_NO_NESTED_SANDBOX: '1' })).toBe(true);
    for (const hostValue of ['0', 'off', 'false', 'none', 'oncall', 'scratch', '1', 'bogus']) {
      expect(isInsideOuterBotmuxSandbox({ BOTMUX_SANDBOX: hostValue })).toBe(false);
    }
  });

  it('clamps runner timeout and extracts ACP config options & permission choices', () => {
    expect(resolveArkLoopRunnerTimeoutMs(undefined)).toBe(600_000);
    expect(resolveArkLoopRunnerTimeoutMs('100')).toBe(5_000);
    expect(resolveArkLoopRunnerTimeoutMs(9_999_999)).toBe(3_600_000);
    expect(pickAllowPermissionOptionId([{ kind: 'reject_once', optionId: 'no' }, { kind: 'allow_once', optionId: 'yes' }])).toBe('yes');
    expect(pickRejectPermissionOptionId([{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }])).toBe('no');
    expect(pickRejectPermissionOptionId([{ kind: 'allow_once', optionId: 'yes' }])).toBeNull();
    const opt = extractAcpConfigOptionValues(
      [{ id: 'model', currentValue: 'gpt-6.2-astra', options: [{ value: 'gpt-6.2-astra' }] }],
      'model',
    );
    expect(opt).toEqual({ currentValue: 'gpt-6.2-astra', values: ['gpt-6.2-astra'] });
  });

  it('accumulates streaming ACP updates without duplicating tool callbacks', () => {
    const started: string[] = [];
    const ended: Array<[string, boolean]> = [];
    const acc = new ArkLoopTurnAccumulator({
      onToolStart: t => started.push(t),
      onToolEnd: (t, isErr) => ended.push([t, isErr]),
    });
    acc.pushUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash' });
    acc.pushUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash' });
    acc.pushUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'failed' });
    acc.pushUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'plan' } });
    acc.pushUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } });
    acc.pushUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } });
    expect(started).toEqual(['bash']);
    expect(ended).toEqual([['bash', true]]);
    expect(acc.finish()).toEqual({ finalText: 'hello world', thoughtText: 'plan' });
  });
});

describe('arkloop CLI adapter registration & contract', () => {
  it('registers arkloop across registry, display names, setup choices, and capability tables', () => {
    expect(CLI_DISPLAY_NAMES.arkloop).toBe('ArkLoop');
    expect(rawCliExecutable('arkloop')).toBe('arkloop');
    expect(resolveCliName('arkloop')).toEqual({ kind: 'cli', cliId: 'arkloop' });
    expect(CLI_ID_CHOICES['43']).toBe('arkloop');
    expect(resolveCliId('43')).toBe('arkloop');
    expect(botAcceptsLaunchModel({ cliId: 'arkloop' })).toBe(true);
    expect(cliHasNoRawPassthroughSurface('arkloop')).toBe(true);
    expect(hasAppRunnerOscControlChannel('arkloop')).toBe(true);
    expect(isConfigurableReasoningCliId('arkloop')).toBe(true);
    expect(reasoningEffortsForCliModel('arkloop', 'gpt-6.2-astra')).toContain('medium');
    expect(backendCliCompatibilityError('zmx', 'arkloop')).toMatch(/cannot carry arkloop/);
    expect(runnerFinalOutcome('arkloop', 'cancelled')).toEqual({ status: 'cancelled', errorCode: 'cancelled' });
    expect(runnerFinalOutcome('arkloop', 'execution_failed')).toEqual({ status: 'failed', errorCode: 'execution_failed' });

    const adapter = createCliAdapterSync('arkloop', '/opt/bin/arkloop');
    expect(adapter.id).toBe('arkloop');
    expect(adapter.resolvedBin).toBe(process.execPath);
    expect(adapter.allowExtraArgs).toBe(false);
    expect(adapter.runnerFramedInput).toBe(true);
    expect(adapter.reliableTurnTerminal).toBe(true);
    expect(adapter.supportsProgramStatus).toBe(true);
    expect(adapter.resumeRequiresCliSessionId).toBe(true);
    expect(adapter.authPaths).toEqual(['~/.ark-agent-loop', '~/.arkcli-bytecloud']);
    expect(adapter.buildResumeCommand?.({ cliSessionId: "sesn-abc'1", workingDir: '/tmp' })).toBe("arkloop resume 'sesn-abc'\\''1'");

    const builtArgs = adapter.buildArgs({
      sessionId: 'sess-1',
      resume: false,
      model: 'doubao-seed-evolving',
      reasoningEffort: 'max',
      disableCliBypass: true,
    });
    expect(builtArgs).toContain('--reasoning-effort');
    expect(builtArgs[builtArgs.indexOf('--reasoning-effort') + 1]).toBe('max');
    expect(builtArgs).toContain('--disable-cli-bypass');
  });

  it('detects live model capabilities via `arkloop models --json`', async () => {
    const dir = makeTempDir('botmux-arkloop-models-');
    const fakeBin = createFakeArkLoopBin(dir);
    const adapter = createArkLoopAdapter(fakeBin);
    const caps = await adapter.detectModelCapabilities?.({});
    expect(caps).toBeTruthy();
    expect(caps?.map(c => c.slug)).toEqual(['doubao-seed-evolving', 'gpt-6.2-astra']);
    expect(caps?.[1].defaultReasoningEffort).toBe('medium');
    expect(caps?.[1].reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });
});

describe('arkloop-runner end-to-end ACP stdio execution', () => {
  it('completes a turn with model, effort, image attachment, and supports cooperative Ctrl-C cancel', async () => {
    const dir = makeTempDir('botmux-arkloop-runner-');
    const fakeBin = createFakeArkLoopBin(dir);
    const imgPath = join(dir, 'sample.png');
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const { command, prefixArgs } = tsRunnerPrefix();
    const runnerPath = resolve(REPO_ROOT, 'src/arkloop-runner.ts');
    const child = spawn(command, [
      ...prefixArgs,
      runnerPath,
      '--session-id', 'sess-test-1',
      '--arkloop-bin', fakeBin,
      '--cwd', dir,
      '--model', 'gpt-6.2-astra',
      '--reasoning-effort', 'medium',
      '--no-transport',
    ], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const markers: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    let rawStdout = '';
    let rawStderr = '';
    const oscRe = /\x1b\]777;botmux:([a-z0-9_-]+):([A-Za-z0-9+/=]+)\x07/g;
    child.stderr.on('data', (chunk: Buffer) => {
      rawStderr += chunk.toString('utf8');
    });

    child.stdout.on('data', (chunk: Buffer) => {
      rawStdout += chunk.toString('utf8');
      let match: RegExpExecArray | null;
      while ((match = oscRe.exec(rawStdout)) !== null) {
        try {
          const payload = JSON.parse(Buffer.from(match[2], 'base64').toString('utf8')) as Record<string, unknown>;
          markers.push({ kind: match[1], payload });
        } catch {
          // ignore malformed test capture
        }
      }
      // Trim parsed prefix so regex does not re-emit old markers.
      const lastBell = rawStdout.lastIndexOf('\x07');
      if (lastBell >= 0) {
        rawStdout = rawStdout.slice(lastBell + 1);
        oscRe.lastIndex = 0;
      }
    });

    const waitFor = async (pred: () => boolean, timeoutMs = 8_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise(r => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for marker; seen=${JSON.stringify(markers)}; stdout=${rawStdout.slice(-300)}; stderr=${rawStderr.slice(-300)}`);
    };

    try {
      const frame1 = Buffer.from(JSON.stringify({
        type: 'message',
        content: 'hello arkloop',
        localImages: [imgPath],
        replyTurnId: 'turn-1',
        replyDispatchAttempt: 0,
      })).toString('base64');
      child.stdin.write(`::botmux-arkloop:${frame1}\n`);

      await waitFor(() => markers.some(m => m.kind === 'final' && m.payload.turnId === 'turn-1'));
      const threadMarker = markers.find(m => m.kind === 'thread');
      expect(threadMarker?.payload.threadId).toBe('sesn-fake-1');

      const final1 = markers.find(m => m.kind === 'final' && m.payload.turnId === 'turn-1');
      expect(final1?.payload.content).toBe('reply(gpt-6.2-astra/medium/img=1): hello arkloop');
      expect(final1?.payload.errorCode).toBeUndefined();

      // Now verify Ctrl-C sends ACP session/cancel and fake server acknowledges it
      const frame2 = Buffer.from(JSON.stringify({
        type: 'message',
        content: 'SLOW_CANCEL task',
        replyTurnId: 'turn-2',
      })).toString('base64');
      child.stdin.write(`::botmux-arkloop:${frame2}\n`);
      await new Promise(r => setTimeout(r, 120));
      const cancelSentAt = Date.now();
      child.stdin.write('\x03');

      await waitFor(() => markers.some(m => m.kind === 'final' && m.payload.turnId === 'turn-2'));
      const final2 = markers.find(m => m.kind === 'final' && m.payload.turnId === 'turn-2');
      expect(final2?.payload.errorCode).toBe('cancelled');
      // Proves ACP session/cancel was transmitted and answered (not 5s SIGTERM fallback).
      expect(final2?.payload.content).toBe('CANCEL_ACK_VIA_ACP');
      expect(Date.now() - cancelSentAt).toBeLessThan(3_000);
    } finally {
      child.kill('SIGTERM');
    }
  });

  it('honors --disable-cli-bypass (no bypass flags, fail-closed permission) and BOTMUX_SEND_RELAY nested-sandbox detection', async () => {
    const dir = makeTempDir('botmux-arkloop-bypass-');
    const fakeBin = createFakeArkLoopBin(dir);
    const { command, prefixArgs } = tsRunnerPrefix();
    const runnerPath = resolve(REPO_ROOT, 'src/arkloop-runner.ts');

    const runPermissionProbe = async (extraArgs: string[], extraEnv: Record<string, string | undefined>) => {
      const env = { ...process.env };
      delete env.BOTMUX_SEND_RELAY;
      delete env.BOTMUX_SANDBOX;
      delete env.ARKLOOP_NO_NESTED_SANDBOX;
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }

      const child = spawn(command, [
        ...prefixArgs,
        runnerPath,
        '--session-id', 'sess-perm-1',
        '--arkloop-bin', fakeBin,
        '--cwd', dir,
        '--no-transport',
        ...extraArgs,
      ], {
        cwd: REPO_ROOT,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const markers: Array<{ kind: string; payload: Record<string, unknown> }> = [];
      let rawStdout = '';
      const oscRe = /\x1b\]777;botmux:([a-z0-9_-]+):([A-Za-z0-9+/=]+)\x07/g;
      child.stdout.on('data', (chunk: Buffer) => {
        rawStdout += chunk.toString('utf8');
        let match: RegExpExecArray | null;
        while ((match = oscRe.exec(rawStdout)) !== null) {
          try {
            markers.push({
              kind: match[1],
              payload: JSON.parse(Buffer.from(match[2], 'base64').toString('utf8')) as Record<string, unknown>,
            });
          } catch {
            // ignore
          }
        }
        const lastBell = rawStdout.lastIndexOf('\x07');
        if (lastBell >= 0) {
          rawStdout = rawStdout.slice(lastBell + 1);
          oscRe.lastIndex = 0;
        }
      });

      try {
        const frame = Buffer.from(JSON.stringify({
          type: 'message',
          content: 'ASK_PERMISSION',
          replyTurnId: 'turn-perm',
        })).toString('base64');
        child.stdin.write(`::botmux-arkloop:${frame}\n`);

        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          const hit = markers.find(m => m.kind === 'final' && m.payload.turnId === 'turn-perm');
          if (hit) return String(hit.payload.content ?? '');
          await new Promise(r => setTimeout(r, 25));
        }
        throw new Error(`Timed out waiting for permission probe; markers=${JSON.stringify(markers)}`);
      } finally {
        child.kill('SIGTERM');
      }
    };

    // Case 1: disableCliBypass + outer sandbox relay -> no --yolo / --dangerously-*, permission rejected
    const restricted = await runPermissionProbe(['--disable-cli-bypass'], {
      BOTMUX_SEND_RELAY: '/tmp/botmux-relay-outbox',
    });
    expect(restricted).toBe('perm=reject_once;args=acp');

    const restrictedExtraArgs = await runPermissionProbe(['--disable-cli-bypass'], {
      ARKLOOP_EXTRA_ARGS: '--yolo --dangerously-bypass-approvals-and-sandbox',
    });
    expect(restrictedExtraArgs).toBe('perm=reject_once;args=acp');

    // Case 2: default (bypass enabled) + outer sandbox relay -> disables nested inner sandbox & allows permission
    const sandboxedDefault = await runPermissionProbe([], {
      BOTMUX_SEND_RELAY: '/tmp/botmux-relay-outbox',
    });
    expect(sandboxedDefault).toBe('perm=allow_once;args=acp,--dangerously-bypass-approvals-and-sandbox');
  });

  it('settles a multi-megabyte answer once through the worker bounded final receiver', async () => {
    const hasFinalControl = loadWorkerFunction<(cliId?: string, adapter?: { runnerFramedInput?: boolean }) => boolean>(
      'hasMinimaxFinalControl', {},
    );
    expect(hasFinalControl('arkloop', { runnerFramedInput: true })).toBe(true);

    const dir = makeTempDir('botmux-arkloop-large-final-');
    const fakeBin = createFakeArkLoopBin(dir);
    const { command, prefixArgs } = tsRunnerPrefix();
    const child = spawn(command, [
      ...prefixArgs,
      resolve(REPO_ROOT, 'src/arkloop-runner.ts'),
      '--session-id', 'sess-large-final',
      '--arkloop-bin', fakeBin,
      '--cwd', dir,
      '--no-transport',
    ], { cwd: REPO_ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
    const decoder = new RunnerControlDecoder();
    const frameKinds: string[] = [];
    const deliveries: Array<Record<string, unknown>> = [];
    let finalEndPayload: Record<string, unknown> | undefined;
    let stderr = '';
    const receiver = new MinimaxFinalReceiver(payload => {
      deliveries.push(payload);
    }, undefined, () => 'ArkLoop');
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.stdout.on('data', chunk => {
      decoder.push(chunk.toString('utf8'), true, body => {
        const separator = body.indexOf(':');
        const kind = body.slice(0, separator);
        const payload = JSON.parse(Buffer.from(body.slice(separator + 1), 'base64').toString('utf8')) as Record<string, unknown>;
        frameKinds.push(kind);
        if (kind === 'final-end') finalEndPayload = payload;
        if (kind === 'final' || kind.startsWith('final-')) {
          receiver.accept(kind, payload, { turnId: 'large-turn', dispatchAttempt: 0 });
        }
      });
    });
    try {
      const frame = Buffer.from(JSON.stringify({
        type: 'message', content: 'LARGE_RESPONSE', replyTurnId: 'large-turn', replyDispatchAttempt: 0,
      })).toString('base64');
      child.stdin.write(`::botmux-arkloop:${frame}\n`);
      const deadline = Date.now() + 20_000;
      while (deliveries.length === 0) {
        if (Date.now() > deadline) throw new Error(`large final did not settle: kinds=${frameKinds.slice(-20)}; stderr=${stderr}`);
        await new Promise(r => setTimeout(r, 25));
      }
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0].content).toBe(('乙' + String.fromCharCode(0)).repeat(800_000));
      expect(deliveries[0].turnId).toBe('large-turn');
      expect(deliveries[0].errorCode).toBeUndefined();
      expect(frameKinds).toContain('final-start');
      expect(frameKinds).toContain('final-chunk');
      expect(frameKinds).toContain('final-end');
      expect(frameKinds).not.toContain('final');
      expect(finalEndPayload).toBeDefined();
      receiver.accept('final-end', finalEndPayload!, { turnId: 'large-turn', dispatchAttempt: 0 });
      expect(deliveries).toHaveLength(1);
    } finally {
      child.kill('SIGTERM');
    }
  });
});
