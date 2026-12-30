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
  mapEffortToArkLoopAcp,
  parseArkLoopModelsCatalog,
  pickAllowPermissionOptionId,
  resolveArkLoopRunnerTimeoutMs,
} from '../src/arkloop-protocol.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';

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

  function send(obj) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
  }

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);

    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'arkloop-fake', version: '0.9.1' } } });
      return;
    }
    if (msg.method === 'session/new' || msg.method === 'session/resume') {
      const sessionId = msg.params?.sessionId || 'sesn-fake-1';
      send({
        id: msg.id,
        result: {
          sessionId,
          configOptions: [
            { id: 'model', category: 'model', currentValue: currentModel, options: [{ value: 'doubao-seed-evolving' }, { value: 'gpt-6.2-astra' }] },
            { id: 'reasoning_effort', category: 'thought_level', currentValue: currentEffort, options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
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
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultReasoningEffort: 'medium',
    });
    expect(parsed[1].reasoningEfforts).toEqual(['low', 'high', 'xhigh', 'none']);

    const caps = toArkLoopModelCapabilities(parsed);
    expect(caps[0].slug).toBe('gpt-6.2-astra');
    expect(caps[0].displayName).toBe('GPT 6.2 Astra');
    expect(caps[0].reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(caps[0].defaultReasoningEffort).toBe('medium');
  });

  it('maps BotMux reasoning efforts against offered ACP values', () => {
    expect(mapEffortToArkLoopAcp('medium', ['low', 'medium', 'high', 'xhigh'])).toBe('medium');
    expect(mapEffortToArkLoopAcp('xhigh', ['low', 'medium', 'high', 'xhigh', 'max'])).toBe('xhigh');
    expect(mapEffortToArkLoopAcp('xhigh', ['low', 'high', 'max', 'none'])).toBe('max');
    expect(mapEffortToArkLoopAcp('medium', ['low', 'high', 'max'])).toBe('high');
    expect(mapEffortToArkLoopAcp('minimal', ['low', 'high'])).toBe('low');
  });

  it('builds arkloop acp launch args cleanly for local, MA, and nested-sandbox modes', () => {
    expect(buildArkLoopAcpArgs({ model: 'gpt-6.2-astra' })).toEqual(['acp', '-m', 'gpt-6.2-astra', '--yolo']);
    expect(buildArkLoopAcpArgs({ model: 'auto', disableNestedSandbox: true })).toEqual([
      'acp',
      '--dangerously-bypass-approvals-and-sandbox',
    ]);
    expect(buildArkLoopAcpArgs({ ma: true, extraArgs: ['--safe'] })).toEqual(['ma-acp', '--yolo', '--safe']);
  });

  it('clamps runner timeout and extracts ACP config options & permission choices', () => {
    expect(resolveArkLoopRunnerTimeoutMs(undefined)).toBe(600_000);
    expect(resolveArkLoopRunnerTimeoutMs('100')).toBe(5_000);
    expect(resolveArkLoopRunnerTimeoutMs(9_999_999)).toBe(3_600_000);
    expect(pickAllowPermissionOptionId([{ kind: 'reject_once', optionId: 'no' }, { kind: 'allow_once', optionId: 'yes' }])).toBe('yes');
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
    expect(adapter.authPaths).toEqual(['~/.ark-agent-loop', '~/.arkcli-bytecloud']);
    expect(adapter.buildResumeCommand?.({ cliSessionId: "sesn-abc'1", workingDir: '/tmp' })).toBe("arkloop resume 'sesn-abc'\\''1'");
  });

  it('detects live model capabilities via `arkloop models --json`', async () => {
    const dir = makeTempDir('botmux-arkloop-models-');
    const fakeBin = createFakeArkLoopBin(dir);
    const adapter = createArkLoopAdapter(fakeBin);
    const caps = await adapter.detectModelCapabilities?.({});
    expect(caps).toBeTruthy();
    expect(caps?.map(c => c.slug)).toEqual(['doubao-seed-evolving', 'gpt-6.2-astra']);
    expect(caps?.[1].defaultReasoningEffort).toBe('medium');
    expect(caps?.[1].reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh']);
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

      // Now verify Ctrl-C sends ACP session/cancel and settles with errorCode: 'cancelled'
      const frame2 = Buffer.from(JSON.stringify({
        type: 'message',
        content: 'SLOW_CANCEL task',
        replyTurnId: 'turn-2',
      })).toString('base64');
      child.stdin.write(`::botmux-arkloop:${frame2}\n`);
      await new Promise(r => setTimeout(r, 120));
      child.stdin.write('\x03');

      await waitFor(() => markers.some(m => m.kind === 'final' && m.payload.turnId === 'turn-2'));
      const final2 = markers.find(m => m.kind === 'final' && m.payload.turnId === 'turn-2');
      expect(final2?.payload.errorCode).toBe('cancelled');
    } finally {
      child.kill('SIGTERM');
    }
  });
});
