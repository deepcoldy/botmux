import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { killProcessTree } from './helpers/process-tree.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { ProgramStatusFramingStream, type ProgramStatusEvent } from '../src/utils/program-status-parser.js';

const FAKE_QODER_ACP = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.QODER_RUNNER_TEST_LOG;
const log = (entry) => {
  if (!logFile) return;
  appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + '\\n');
};
const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
};

log({
  type: 'spawn',
  pid: process.pid,
  args: process.argv.slice(2),
  cwd: process.cwd(),
  configDirEnv: process.env.QODER_CONFIG_DIR ?? null,
});

const MODELS = {
  'qoder-pro': {
    efforts: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
    defaultEffort: 'medium',
  },
  'qoder-lite': {
    efforts: [],
    defaultEffort: undefined,
  },
};

const MODES = [
  { id: 'default', name: 'Default' },
  { id: 'acceptEdits', name: 'Accept Edits' },
  { id: 'auto', name: 'Auto' },
  { id: 'dontAsk', name: 'Dont Ask' },
  { id: 'yolo', name: 'YOLO' },
];

let sessionId = 'qoder-sess-1';
let mode = 'default';
let model = 'qoder-pro';
let effort = 'medium';
let activePrompt = null;
let nextReqId = 500;
const pendingReverse = new Map();

function buildConfigOptions() {
  const spec = MODELS[model] ?? MODELS['qoder-pro'];
  const opts = [
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: Object.keys(MODELS).map(m => ({ value: m, name: m })),
    },
    {
      id: 'mode',
      category: 'mode',
      type: 'select',
      currentValue: mode,
      options: MODES.map(m => ({ value: m.id, name: m.name })),
    },
  ];
  if (spec.efforts.length > 0) {
    opts.push({
      id: 'reasoning_effort',
      category: 'thought_level',
      type: 'select',
      currentValue: effort ?? spec.defaultEffort,
      options: spec.efforts,
    });
  }
  return opts;
}

function envelope() {
  return {
    sessionId,
    modes: { currentModeId: mode, availableModes: MODES },
    models: {
      currentModelId: model,
      availableModels: Object.keys(MODELS).map(m => ({ modelId: m, name: m })),
    },
    configOptions: buildConfigOptions(),
  };
}

function update(u) {
  send({ method: 'session/update', params: { sessionId, update: u } });
}

function sendReverse(method, params) {
  const id = nextReqId++;
  return new Promise((resolveReq, rejectReq) => {
    pendingReverse.set(id, { resolveReq, rejectReq });
    send({ id, method, params });
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ type: 'rpc', msg });

  if (msg.id !== undefined && msg.method === undefined) {
    const entry = pendingReverse.get(msg.id);
    if (entry) {
      pendingReverse.delete(msg.id);
      if (msg.error) entry.rejectReq(new Error(msg.error.message || 'rpc_error'));
      else entry.resolveReq(msg.result);
    }
    return;
  }

  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'qodercli', version: '1.1.103' },
        agentCapabilities: {
          loadSession: true,
          // Positive multimodal frame test expects images to pass the gate.
          promptCapabilities: { image: true },
          sessionCapabilities: { resume: {}, close: {}, fork: {}, list: {}, delete: {} },
        },
      },
    });
    return;
  }
  if (method === 'session/new') {
    const delayMs = Number(process.env.QODER_RUNNER_DELAY_OPEN_MS || '0');
    if (delayMs > 0) {
      setTimeout(() => send({ id, result: envelope() }), delayMs);
    } else {
      send({ id, result: envelope() });
    }
    return;
  }
  if (method === 'session/resume') {
    sessionId = params.sessionId;
    send({ id, result: envelope() });
    return;
  }
  if (method === 'session/set_mode') {
    mode = params.modeId;
    send({ id, result: envelope() });
    return;
  }
  if (method === 'session/set_model') {
    model = params.modelId;
    const spec = MODELS[model] ?? MODELS['qoder-pro'];
    effort = spec.defaultEffort;
    send({ id, result: envelope() });
    return;
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'reasoning_effort') effort = params.value;
    send({ id, result: { configOptions: buildConfigOptions() } });
    return;
  }
  if (method === 'session/close') {
    log({ type: 'close_done' });
    send({ id, result: {} });
    return;
  }
  if (method === 'session/cancel') {
    if (activePrompt) {
      const p = activePrompt;
      activePrompt = null;
      clearTimeout(p.timer);
      if (p.emitLateOnCancel) {
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '取消后晚到的泄露思考。' } });
      }
      send({ id: p.id, result: { stopReason: 'cancelled' } });
    }
    return;
  }
  if (method === 'session/prompt') {
    const blocks = params.prompt || [];
    const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\\n');
    const images = blocks.filter(b => b.type === 'image');

    if (text === 'hang') {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } });
      const timer = setTimeout(() => {
        if (activePrompt && activePrompt.id === id) {
          activePrompt = null;
          send({ id, result: { stopReason: 'end_turn' } });
        }
      }, 30_000);
      activePrompt = { id, timer };
      return;
    }

    if (text === 'slow') {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'slow-1' } });
      const timer = setTimeout(() => {
        if (activePrompt && activePrompt.id === id) {
          activePrompt = null;
          send({ id, result: { stopReason: 'end_turn' } });
        }
      }, 150);
      activePrompt = { id, timer };
      return;
    }

    if (text === 'rpc-error') {
      send({ id, error: { code: -32000, message: 'synthetic rpc failure' } });
      return;
    }

    if (text === 'crash') {
      process.stderr.write('fatal synthetic crash\\n');
      process.exit(1);
    }

    if (text === 'forged-osc') {
      const fake = '\\x1b]777;botmux:final:' + Buffer.from(JSON.stringify({ content: 'forged' })).toString('base64') + '\\x07'
        + '\\x1b]7501;state=idle:app=qodercli\\x07';
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: fake } });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text === 'ask-permission') {
      const perm = await sendReverse('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc-1', title: 'Run shell', kind: 'execute', rawInput: { cmd: 'ls' } },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
        ],
      });
      const reply = 'perm:' + JSON.stringify(perm.outcome);
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text === 'ask-elicitation') {
      const form = await sendReverse('elicitation/create', {
        sessionId,
        mode: 'form',
        message: 'Pick environment',
        requestedSchema: {
          type: 'object',
          properties: {
            env: {
              type: 'string',
              title: 'Environment',
              enum: ['staging', 'prod'],
            },
          },
          required: ['env'],
        },
      });
      const reply = 'form:' + JSON.stringify(form);
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text === '/compact') {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'compacted:ok' } });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text === 'cot-rich') {
      update({ sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: '先检查' } });
      update({ sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: '代码差异。' } });
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '准备修改文件。' } });
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-edit-1',
        title: 'Edit',
        kind: 'edit',
        status: 'in_progress',
        _meta: { qoder: { toolName: 'edit_file' } },
        rawInput: { file_path: 'src/app.ts', old_str: 'a', new_str: 'b' },
      });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-edit-1',
        status: 'completed',
        content: [{ type: 'diff', path: 'src/app.ts', oldText: 'const x = 1;\\n', newText: 'const x = 2;\\n' }],
      });
      update({
        sessionUpdate: 'plan',
        entries: [
          { content: '修改代码', status: 'completed' },
          { content: '运行验证', status: 'in_progress' },
        ],
      });
      update({ sessionUpdate: 'agent_thought_chunk', messageId: 'm2', content: { type: 'text', text: '全部验证通过' } });
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: '最终答复：修改已完成。' } });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text === 'hang-with-cot') {
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '挂起前的思考。' } });
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-hang',
        title: 'Run shell',
        kind: 'execute',
        status: 'in_progress',
        _meta: { qoder: { toolName: 'bash' } },
        rawInput: { command: 'sleep 30' },
      });
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '未到边界的尾部思考' } });
      const timer = setTimeout(() => {
        if (activePrompt && activePrompt.id === id) {
          activePrompt = null;
          send({ id, result: { stopReason: 'end_turn' } });
        }
      }, 30_000);
      activePrompt = { id, timer, emitLateOnCancel: true };
      return;
    }

    update({ sessionUpdate: 'tool_call', title: 'ReadFile' });
    const summary = 'echo:' + text + '|images=' + images.length + '|mode=' + mode + '|model=' + model + '|effort=' + (effort ?? 'none');
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: summary } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
`;

const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
const servers: Server[] = [];
const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

async function terminateChild(child: ChildProcessWithoutNullStreams, graceMs = 5_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>(r => child.once('close', () => r()));
  child.kill('SIGTERM');
  let escalated = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    killTimer = setTimeout(() => {
      escalated = true;
      void killProcessTree(child);
    }, graceMs);
    killTimer.unref?.();
    await Promise.race([
      closed,
      new Promise<void>(r => {
        hardTimer = setTimeout(r, graceMs + 3_000);
        hardTimer.unref?.();
      }),
    ]);
  } finally {
    if (killTimer) clearTimeout(killTimer);
    if (hardTimer) clearTimeout(hardTimer);
  }
  if (!escalated && child.exitCode === null && child.signalCode === null) {
    await killProcessTree(child);
  }
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    await terminateChild(child);
  }
  for (const server of servers.splice(0)) {
    const closed = new Promise<void>(r => server.close(() => r()));
    server.closeAllConnections?.();
    await closed;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), 'botmux-qoder-runner-'));
  roots.push(root);
  const scriptPath = join(root, 'fake-qoder-acp.mjs');
  writeFileSync(scriptPath, FAKE_QODER_ACP);
  const executable = join(root, 'qodercli');
  const prefix = tsRunnerPrefix();
  writeFileSync(
    executable,
    `#!/bin/sh\nexec ${[prefix.command, scriptPath].map(quote).join(' ')} "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(executable, 0o755);
  return { root, executable, log: join(root, 'calls.jsonl') };
}

function parseOsc777Markers(stdout: string) {
  return [...stdout.matchAll(/\x1b\]777;botmux:([a-z][a-z0-9_-]*):([A-Za-z0-9+/=]+)\x07/g)]
    .map(m => ({ kind: m[1]!, payload: JSON.parse(Buffer.from(m[2]!, 'base64').toString('utf8')) }));
}

function parseOsc7501Events(stdout: string): ProgramStatusEvent[] {
  const parser = new ProgramStatusFramingStream();
  const events: ProgramStatusEvent[] = [];
  for (const part of parser.feed(stdout)) {
    if (part.type === 'status') events.push(part.event);
  }
  return events;
}

function readLog(logPath: string) {
  try {
    return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  } catch {
    return [];
  }
}

async function waitFor(check: () => boolean, timeoutMs = 20_000, label?: string) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(label ? `qoder runner did not reach expected state: ${label}` : 'qoder runner did not reach expected state');
    }
    await new Promise(r => setTimeout(r, 20));
  }
}

/**
 * Outer per-test budget for the multi-phase real-process suites. Each serial
 * `waitFor` below polls with a 20s deadline; the heaviest case (the combined
 * interrupt/Ctrl-C test) chains six such waits across three phases, so the
 * outer cap must stay above their serial sum (6 × 20s = 120s) plus process
 * spawn/teardown margin. 150s also stays under the Bun shard harness's
 * per-test `--timeout=180000`. A tight 30s outer cap can kill a test that is
 * still progressing through slow phases under CI load (R2 on #4714).
 */
const HEAVY_TEST_TIMEOUT_MS = 150_000;

/** Wait until a turn's `final` marker AND the trailing post-final OSC 7501 `idle`
 *  marker have both arrived on stdout (they are written in separate stdout writes
 *  and can arrive across pipe chunks). Comparing byte offsets guarantees a forged
 *  pre-final `idle` cannot satisfy the wait prematurely. */
async function waitForTurnSettled(
  getStdout: () => string,
  turnId: string,
  timeoutMs = 20_000,
) {
  await waitFor(() => {
    const stdout = getStdout();
    const hasFinal = parseOsc777Markers(stdout).some(m => m.kind === 'final' && m.payload.turnId === turnId);
    if (!hasFinal) return false;
    const finalIdx = stdout.lastIndexOf('\x1b]777;botmux:final:');
    const lastIdleIdx = stdout.lastIndexOf('\x1b]7501;state=idle:app=qodercli\x07');
    return finalIdx !== -1 && lastIdleIdx > finalIdx;
  }, timeoutMs, `turn ${turnId} settled with trailing idle`);
}

function startRunner(
  extra: string[] = [],
  opts: {
    hiddenEntry?: boolean;
    existingFixture?: ReturnType<typeof createFixture>;
    extraEnv?: Record<string, string>;
  } = {},
) {
  const f = opts.existingFixture ?? createFixture();
  const child = spawnTsScript(
    resolve('src/qoder-runner.ts'),
    [
      ...(opts.hiddenEntry ? ['__qoder-runner'] : []),
      '--qoder-bin', f.executable,
      '--cwd', f.root,
      '--config-dir', join(f.root, 'qoder-cfg'),
      ...extra,
    ],
    { env: { ...process.env, QODER_RUNNER_TEST_LOG: f.log, ...opts.extraEnv } },
  ) as ChildProcessWithoutNullStreams;
  children.push(child);
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(r =>
    child.once('close', (code, signal) => r({ code, signal })));
  const h = { ...f, child, closed, stdout: '', stderr: '' };
  child.stdout.on('data', chunk => { h.stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { h.stderr += chunk.toString(); });

  const sendFrame = (payload: Record<string, unknown>) => {
    child.stdin.write(`::botmux-qodercli:${Buffer.from(JSON.stringify(payload)).toString('base64')}\n`);
  };

  return { h, sendFrame };
}

interface MockAskServerDiagnostic {
  kind: 'empty_body' | 'invalid_json' | 'handler_error' | 'request_error' | 'response_error' | 'server_error';
  message: string;
  rawBody?: string;
}

function writeMockJsonResponse(res: ServerResponse, statusCode: number, payload: Record<string, unknown>) {
  if (res.destroyed || res.writableEnded) return;
  try {
    res.writeHead(statusCode, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  } catch {
    // Ignore socket close races during teardown or client abort.
  }
}

async function startMockAskServer(
  handler: (body: Record<string, any>) => { answers: string[][]; delayMs?: number },
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'botmux-qoder-ask-'));
  roots.push(dataDir);
  const requests: Record<string, any>[] = [];
  const diagnostics: MockAskServerDiagnostic[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    let reqErrored = false;
    req.on('error', err => {
      reqErrored = true;
      diagnostics.push({ kind: 'request_error', message: err.message });
    });
    res.on('error', err => {
      diagnostics.push({ kind: 'response_error', message: err.message });
    });
    req.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      void (async () => {
        if (reqErrored || res.destroyed || res.writableEnded) return;
        const rawBody = Buffer.concat(chunks).toString('utf8');
        if (rawBody.trim().length === 0) {
          diagnostics.push({ kind: 'empty_body', message: 'empty request body', rawBody });
          writeMockJsonResponse(res, 400, { error: 'empty_body', message: 'Request body is empty' });
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          diagnostics.push({ kind: 'invalid_json', message, rawBody });
          writeMockJsonResponse(res, 400, { error: 'invalid_json', message });
          return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          diagnostics.push({ kind: 'invalid_json', message: 'request body must be a JSON object', rawBody });
          writeMockJsonResponse(res, 400, { error: 'invalid_json', message: 'Request body must be a JSON object' });
          return;
        }
        const body = parsed as Record<string, any>;
        requests.push(body);
        const reply = handler(body);
        if (reply.delayMs) {
          if (res.destroyed || res.writableEnded) return;
          const aborted = await new Promise<boolean>(resolveWait => {
            let settled = false;
            const finish = (cancelled: boolean) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              res.off('close', onClose);
              server.off('close', onClose);
              resolveWait(cancelled);
            };
            const onClose = () => finish(true);
            const timer = setTimeout(() => finish(false), reply.delayMs);
            timer.unref?.();
            res.once('close', onClose);
            server.once('close', onClose);
          });
          if (aborted || res.destroyed || res.writableEnded) return;
        }
        writeMockJsonResponse(res, 200, {
          kind: 'answered',
          answers: reply.answers,
          by: 'ou_tester',
          comment: null,
          timedOut: false,
        });
      })().catch(err => {
        const message = err instanceof Error ? err.message : String(err);
        diagnostics.push({ kind: 'handler_error', message });
        writeMockJsonResponse(res, 500, { error: 'handler_error', message });
      });
    });
  });
  servers.push(server);
  await new Promise<void>((resolveListen, rejectListen) => {
    const onStartupError = (err: Error) => {
      server.off('listening', onListening);
      rejectListen(err);
    };
    const onListening = () => {
      server.off('error', onStartupError);
      server.on('error', err => {
        diagnostics.push({ kind: 'server_error', message: err.message });
      });
      resolveListen();
    };
    server.once('error', onStartupError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
  const port = (server.address() as AddressInfo).port;
  const appId = 'cli_qoder_test';
  mkdirSync(join(dataDir, 'dashboard-daemons'), { recursive: true });
  mkdirSync(join(dataDir, '.botmux'), { recursive: true });
  writeFileSync(join(dataDir, '.botmux', '.dashboard-secret'), 'test-secret-token', { mode: 0o600 });
  writeFileSync(
    join(dataDir, 'dashboard-daemons', `${appId}.json`),
    JSON.stringify({ larkAppId: appId, ipcPort: port, lastHeartbeat: Date.now() }),
  );
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    diagnostics,
    env: {
      HOME: dataDir,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sess-ask-1',
      BOTMUX_LARK_APP_ID: appId,
      BOTMUX_CHAT_ID: 'oc_chat_1',
    },
  };
}

describe('qoder-runner', () => {
  it('emits OSC 7501 idle/working, OSC 777 thread/runtime/reasoning/final, forwards CLI flags, and reuses ACP process', async () => {
    const f = createFixture();
    const extraDir = join(f.root, 'extra-ws');
    const pluginDir = join(f.root, 'plugin-a');
    mkdirSync(extraDir, { recursive: true });
    mkdirSync(pluginDir, { recursive: true });

    const r = startRunner(
      [
        '--model', 'qoder-pro',
        '--effort', 'high',
        '--permission-mode', 'yolo',
        '--append-system-prompt', 'Always reply concisely',
        '--plugin-dir', pluginDir,
        '--add-dir', extraDir,
      ],
      { hiddenEntry: true, existingFixture: f },
    );

    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle' && e.app === 'qodercli'));
    expect(r.h.stdout).toContain('Qoder CLI runner ready');

    // Standard writeRunnerInput message frame
    r.sendFrame({ type: 'message', content: 'hello world', replyTurnId: 'turn-1', replyDispatchAttempt: 1 });
    await waitForTurnSettled(() => r.h.stdout, 'turn-1');

    const markers1 = parseOsc777Markers(r.h.stdout);
    expect(markers1.find(m => m.kind === 'thread')?.payload).toEqual({ threadId: 'qoder-sess-1' });
    expect(markers1.some(m => m.kind === 'runtime' && m.payload.model === 'qoder-pro' && m.payload.mode === 'yolo')).toBe(true);
    expect(markers1.some(m => m.kind === 'reasoning_observed' && m.payload.nativeSessionId === 'qoder-sess-1' && m.payload.reasoningEffort === 'high')).toBe(true);
    expect(markers1.find(m => m.kind === 'final' && m.payload.turnId === 'turn-1')?.payload).toMatchObject({
      content: 'echo:hello world|images=0|mode=yolo|model=qoder-pro|effort=high',
      turnId: 'turn-1',
      dispatchAttempt: 1,
    });

    // Rich multimodal prompt frame
    r.sendFrame({
      type: 'prompt',
      text: 'describe image',
      images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
      turnId: 'turn-2',
      dispatchAttempt: 1,
    });
    await waitForTurnSettled(() => r.h.stdout, 'turn-2');
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-2')?.payload).toMatchObject({
      content: 'echo:describe image|images=1|mode=yolo|model=qoder-pro|effort=high',
      turnId: 'turn-2',
    });

    // Compact frame
    r.sendFrame({ type: 'compact', turnId: 'turn-3', dispatchAttempt: 1 });
    await waitForTurnSettled(() => r.h.stdout, 'turn-3');
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-3')?.payload).toMatchObject({
      content: 'compacted:ok',
      turnId: 'turn-3',
    });

    // Verify OSC 7501 state sequence: idle -> working -> idle -> working -> idle -> working -> idle
    const states = parseOsc7501Events(r.h.stdout).map(e => `${e.state}:${e.app}`);
    expect(states).toEqual([
      'idle:qodercli',
      'working:qodercli', 'idle:qodercli',
      'working:qodercli', 'idle:qodercli',
      'working:qodercli', 'idle:qodercli',
    ]);

    r.h.child.kill('SIGTERM');
    const exit = await r.h.closed;
    expect(exit.code).toBe(0);

    const log = readLog(r.h.log);
    const spawns = log.filter(e => e.type === 'spawn');
    expect(spawns).toHaveLength(1);
    expect(spawns[0].configDirEnv).toBe(join(f.root, 'qoder-cfg'));
    expect(spawns[0].args).toEqual([
      '--acp',
      '--config-dir', join(f.root, 'qoder-cfg'),
      '--append-system-prompt', 'Always reply concisely',
      '--plugin-dir', pluginDir,
      '--add-dir', extraDir,
    ]);
    expect(log.filter(e => e.type === 'rpc' && e.msg.method === 'session/prompt')).toHaveLength(3);
    expect(log.filter(e => e.type === 'rpc' && e.msg.method === 'session/close')).toHaveLength(1);
  }, HEAVY_TEST_TIMEOUT_MS);

  it('publishes null reasoning_observed when model does not expose reasoning_effort', async () => {
    const r = startRunner(['--model', 'qoder-lite']);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));

    r.sendFrame({ type: 'prompt', text: 'hi lite', turnId: 'turn-lite' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-lite'));

    const markers = parseOsc777Markers(r.h.stdout);
    expect(markers.some(m => m.kind === 'reasoning_observed' && m.payload.reasoningEffort === null)).toBe(true);
  });

  it('supports cooperative mid-turn interrupt frame and keeps session warm for follow-up turn', async () => {
    const r = startRunner();
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));

    r.sendFrame({ type: 'prompt', text: 'hang', turnId: 'turn-hang', dispatchAttempt: 1 });
    await waitFor(() => readLog(r.h.log).some(e => e.type === 'rpc' && e.msg.method === 'session/prompt'));

    r.sendFrame({ type: 'interrupt' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-hang'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-hang')?.payload).toMatchObject({
      errorCode: 'cancelled',
      turnId: 'turn-hang',
    });

    r.sendFrame({ type: 'prompt', text: 'after-cancel', turnId: 'turn-next', dispatchAttempt: 1 });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-next'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-next')?.payload).toMatchObject({
      content: 'echo:after-cancel|images=0|mode=yolo|model=qoder-pro|effort=medium',
      turnId: 'turn-next',
    });

    const log = readLog(r.h.log);
    expect(log.filter(e => e.type === 'spawn')).toHaveLength(1);
    expect(log.some(e => e.type === 'rpc' && e.msg.method === 'session/cancel')).toBe(true);
  });

  it('bridges permission and elicitation reverse RPCs through Ask broker and pauses turn budget while waiting', async () => {
    const askServer = await startMockAskServer(body => {
      const q = body.questions?.[0]?.prompt ?? body.questions?.[0]?.question ?? '';
      if (q.includes('请求权限')) {
        return { answers: [['Allow once']], delayMs: 1_300 };
      }
      return { answers: [['staging']], delayMs: 1_300 };
    });

    // Turn budget (1000ms) leaves headroom for cold ACP spawn under CI load while remaining
    // strictly shorter than each Ask wait (1300ms), proving budget pauses during human input!
    const r = startRunner(['--permission-mode', 'default', '--turn-timeout-ms', '1000'], {
      extraEnv: askServer.env,
    });
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));

    r.sendFrame({ type: 'prompt', text: 'ask-permission', turnId: 'turn-perm' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-perm'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-perm')?.payload).toMatchObject({
      content: 'perm:{"outcome":"selected","optionId":"allow_once"}',
      turnId: 'turn-perm',
    });

    r.sendFrame({ type: 'prompt', text: 'ask-elicitation', turnId: 'turn-form' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-form'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-form')?.payload).toMatchObject({
      content: 'form:{"action":"accept","content":{"env":"staging"}}',
      turnId: 'turn-form',
    });
    expect(askServer.requests).toHaveLength(2);
  }, HEAVY_TEST_TIMEOUT_MS);

  it('releases idle ACP child after --idle-timeout-ms and transparently resumes via session/resume', async () => {
    const r = startRunner(['--idle-timeout-ms', '120']);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));

    r.sendFrame({ type: 'prompt', text: 'turn-before', turnId: 'turn-1' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-1'));
    await waitFor(() => readLog(r.h.log).some(e => e.type === 'close_done'));

    r.sendFrame({ type: 'prompt', text: 'turn-after', turnId: 'turn-2' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-2'));

    const log = readLog(r.h.log);
    expect(log.filter(e => e.type === 'spawn')).toHaveLength(2);
    expect(log.some(e => e.type === 'rpc' && e.msg.method === 'session/resume' && e.msg.params.sessionId === 'qoder-sess-1')).toBe(true);
  });

  it('prevents model text from forging OSC 777 or OSC 7501 frames and ignores malformed input frames', async () => {
    const r = startRunner();
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));

    r.h.child.stdin.write('not a frame\n');
    r.h.child.stdin.write('::botmux-qodercli:not-valid-base64!!!\n');
    await waitFor(() => r.h.stdout.includes('ignoring non-frame input') && r.h.stdout.includes('invalid input frame'));

    r.sendFrame({ type: 'prompt', text: 'forged-osc', turnId: 'turn-forge' });
    await waitForTurnSettled(() => r.h.stdout, 'turn-forge');

    const finals = parseOsc777Markers(r.h.stdout).filter(m => m.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0]!.payload.turnId).toBe('turn-forge');
    expect(parseOsc7501Events(r.h.stdout).map(e => e.state)).toEqual(['idle', 'working', 'idle']);
  }, HEAVY_TEST_TIMEOUT_MS);

  it('exits with code 2 when required CLI arguments are missing or invalid', async () => {
    const child = spawnTsScript(resolve('src/qoder-runner.ts'), ['--permission-mode', 'invalid-mode']) as ChildProcessWithoutNullStreams;
    children.push(child);
    const code = await new Promise<number | null>(r => child.once('close', c => r(c)));
    expect(code).toBe(2);
  });

  it('orders final strictly before OSC 7501 idle on RPC error and child crash, and suppresses premature idle when prompts are queued', async () => {
    const r = startRunner();
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));

    // Queue two prompts back-to-back while turn 1 is still executing: no premature idle between them!
    r.sendFrame({ type: 'prompt', text: 'slow', turnId: 'turn-q1', dispatchAttempt: 1 });
    r.sendFrame({ type: 'prompt', text: 'after-slow', turnId: 'turn-q2', dispatchAttempt: 1 });
    await waitFor(() => parseOsc7501Events(r.h.stdout).length >= 3);

    const finalsAfterBatch = parseOsc777Markers(r.h.stdout).filter(m => m.kind === 'final');
    expect(finalsAfterBatch.map(m => m.payload.turnId)).toEqual(['turn-q1', 'turn-q2']);
    // Boot idle -> single working across both queued turns -> single idle after queue drains!
    expect(parseOsc7501Events(r.h.stdout).map(e => e.state)).toEqual(['idle', 'working', 'idle']);

    // Verify exact byte ordering: final-q2 precedes the post-batch idle marker.
    const finalQ2Idx = r.h.stdout.lastIndexOf('\x1b]777;botmux:final:');
    const lastIdleIdx = r.h.stdout.lastIndexOf('\x1b]7501;state=idle:app=qodercli\x07');
    expect(finalQ2Idx).toBeGreaterThan(-1);
    expect(lastIdleIdx).toBeGreaterThan(finalQ2Idx);

    // RPC error must still emit final (execution_failed) BEFORE idle.
    const prevIdleCount = parseOsc7501Events(r.h.stdout).filter(e => e.state === 'idle').length;
    r.sendFrame({ type: 'prompt', text: 'rpc-error', turnId: 'turn-err' });
    await waitFor(() => parseOsc7501Events(r.h.stdout).filter(e => e.state === 'idle').length > prevIdleCount);
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-err')?.payload).toMatchObject({
      errorCode: 'execution_failed',
      turnId: 'turn-err',
    });
    expect(r.h.stdout.lastIndexOf('\x1b]7501;state=idle:app=qodercli\x07'))
      .toBeGreaterThan(r.h.stdout.lastIndexOf('\x1b]777;botmux:final:'));

    // Child crash must emit final (execution_failed) BEFORE idle and allow a clean recovery turn.
    const prevIdleCount2 = parseOsc7501Events(r.h.stdout).filter(e => e.state === 'idle').length;
    r.sendFrame({ type: 'prompt', text: 'crash', turnId: 'turn-crash' });
    await waitFor(() => parseOsc7501Events(r.h.stdout).filter(e => e.state === 'idle').length > prevIdleCount2);
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-crash')?.payload).toMatchObject({
      errorCode: 'execution_failed',
      turnId: 'turn-crash',
    });
    expect(r.h.stdout.lastIndexOf('\x1b]7501;state=idle:app=qodercli\x07'))
      .toBeGreaterThan(r.h.stdout.lastIndexOf('\x1b]777;botmux:final:'));

    // Follow-up turn recovers by spawning a fresh ACP child.
    r.sendFrame({ type: 'prompt', text: 'recovered', turnId: 'turn-recover' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-recover'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-recover')?.payload).toMatchObject({
      content: 'echo:recovered|images=0|mode=yolo|model=qoder-pro|effort=medium',
    });
  }, HEAVY_TEST_TIMEOUT_MS);

  it('treats idle interrupt/Ctrl-C as no-op and cleanly unwinds interrupts during session.open() and Ask waits', async () => {
    // 1) Idle interrupt + raw Ctrl-C must be no-ops (no bogus final, runner stays alive).
    // Delay session/new by 10s so scheduling jitter cannot let open() finish before Ctrl-C aborts it
    // (Ctrl-C tears down the opening child immediately, so the delay adds 0ms on the happy path).
    const rOpen = startRunner([], { extraEnv: { QODER_RUNNER_DELAY_OPEN_MS: '10000' } });
    await waitFor(() => parseOsc7501Events(rOpen.h.stdout).some(e => e.state === 'idle'), 20_000, 'rOpen boot idle');
    rOpen.sendFrame({ type: 'interrupt' });
    rOpen.h.child.stdin.write('\x03');
    await new Promise(resolveDelay => setTimeout(resolveDelay, 80));
    expect(parseOsc777Markers(rOpen.h.stdout).filter(m => m.kind === 'final')).toHaveLength(0);

    // 2) Interrupt while session.open() (session/new) is still in flight.
    rOpen.sendFrame({ type: 'prompt', text: 'hello', turnId: 'turn-open-cancel' });
    await waitFor(() => readLog(rOpen.h.log).some(e => e.type === 'rpc' && e.msg.method === 'session/new'), 20_000, 'session/new logged');
    rOpen.h.child.stdin.write('\x03');
    await waitFor(() => parseOsc7501Events(rOpen.h.stdout).filter(e => e.state === 'idle').length >= 2, 20_000, 'rOpen post-cancel idle');
    expect(parseOsc777Markers(rOpen.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-open-cancel')?.payload).toMatchObject({
      errorCode: 'cancelled',
      turnId: 'turn-open-cancel',
    });

    // 3) Interrupt during Ask permission wait with a turn budget shorter than the Ask wait
    //    must report `cancelled` (not `turn_budget_exhausted`). Give 2s budget headroom so
    //    cold-spawning the ACP child cannot exhaust the budget before reaching Ask under load.
    const askServer = await startMockAskServer(() => ({ answers: [['Allow once']], delayMs: 10_000 }));
    const rAsk = startRunner(['--permission-mode', 'default', '--turn-timeout-ms', '2000'], {
      extraEnv: askServer.env,
    });
    await waitFor(() => parseOsc7501Events(rAsk.h.stdout).some(e => e.state === 'idle'), 20_000, 'rAsk boot idle');
    rAsk.sendFrame({ type: 'prompt', text: 'ask-permission', turnId: 'turn-ask-cancel' });
    await waitFor(() => askServer.requests.length === 1, 20_000, 'askServer received permission request');
    rAsk.sendFrame({ type: 'interrupt' });
    await waitFor(() => parseOsc7501Events(rAsk.h.stdout).filter(e => e.state === 'idle').length >= 2, 20_000, 'rAsk post-cancel idle');
    expect(parseOsc777Markers(rAsk.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-ask-cancel')?.payload).toMatchObject({
      errorCode: 'cancelled',
      turnId: 'turn-ask-cancel',
    });
  }, HEAVY_TEST_TIMEOUT_MS);

  it('discards oversized stdin frames without killing or wedging subsequent valid frames, and forwards dash-prefixed prompts safely', async () => {
    const r = startRunner(['--append-system-prompt', '- leading dash\n--model fake']);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));

    // Malformed JSON inside valid base64 + truncated base64 + oversized (>8 MiB) frame.
    const badJsonB64 = Buffer.from('{not-json', 'utf8').toString('base64');
    r.h.child.stdin.write(`::botmux-qodercli:${badJsonB64}\n`);
    r.h.child.stdin.write('::botmux-qodercli:abc\n');
    r.h.child.stdin.write(`::botmux-qodercli:${'A'.repeat(8 * 1024 * 1024 + 64)}\n`);
    await waitFor(() => r.h.stdout.includes('[Qoder CLI] input frame exceeds limit'));

    // Subsequent valid frame MUST execute cleanly on the same surviving runner!
    r.sendFrame({ type: 'prompt', text: 'still-alive', turnId: 'turn-after-oversized' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-after-oversized'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-after-oversized')?.payload).toMatchObject({
      content: 'echo:still-alive|images=0|mode=yolo|model=qoder-pro|effort=medium',
      turnId: 'turn-after-oversized',
    });

    const spawns = readLog(r.h.log).filter(e => e.type === 'spawn');
    expect(spawns).toHaveLength(1);
    expect(spawns[0].args).toContain('--append-system-prompt=- leading dash\n--model fake');
  }, HEAVY_TEST_TIMEOUT_MS);

  it('streams structured cot markers for thinking, interim text, _meta toolName, diff, and plan strictly before final without leaking final reply', async () => {
    const r = startRunner();
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));

    r.sendFrame({ type: 'prompt', text: 'cot-rich', turnId: 'turn-cot', dispatchAttempt: 2 });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-cot'));

    const allMarkers = parseOsc777Markers(r.h.stdout);
    const finalIdx = allMarkers.findIndex(m => m.kind === 'final' && m.payload.turnId === 'turn-cot');
    const cotMarkers = allMarkers.filter(m => m.kind === 'cot');
    expect(cotMarkers.length).toBeGreaterThan(0);
    expect(allMarkers.findLastIndex(m => m.kind === 'cot')).toBeLessThan(finalIdx);
    for (const marker of cotMarkers) {
      expect(marker.payload.turnId).toBe('turn-cot');
      expect(marker.payload.dispatchAttempt).toBe(2);
    }

    const entries = cotMarkers.flatMap(m => m.payload.entries);
    expect(entries).toEqual([
      { kind: 'thinking', text: '先检查代码差异。' },
      { kind: 'text', text: '准备修改文件。' },
      {
        kind: 'tool_call',
        id: 'tc-edit-1',
        name: 'edit_file',
        args: '{"file_path":"src/app.ts","old_str":"a","new_str":"b"}',
        subject: 'src/app.ts',
      },
      { kind: 'tool_result', id: 'tc-edit-1', result: 'edit src/app.ts (+1/-1)' },
      { kind: 'thinking', text: '计划进度：\n- [x] 修改代码\n- [~] 运行验证' },
      { kind: 'thinking', text: '全部验证通过' },
    ]);
    expect(allMarkers[finalIdx]?.payload).toMatchObject({
      content: '最终答复：修改已完成。',
      turnId: 'turn-cot',
      dispatchAttempt: 2,
    });
    expect(JSON.stringify(entries)).not.toContain('最终答复：修改已完成。');
  });

  it('fences CoT on interrupt/cancel (blocking trailing flush and late chunks) and recovers cleanly on the next turn', async () => {
    const r = startRunner();
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));

    r.sendFrame({ type: 'prompt', text: 'hang-with-cot', turnId: 'turn-cancel-cot', dispatchAttempt: 1 });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(
      m => m.kind === 'cot' && m.payload.entries?.some((e: Record<string, unknown>) => e.kind === 'tool_call' && e.id === 'tc-hang'),
    ));

    r.sendFrame({ type: 'interrupt' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(
      m => m.kind === 'final' && m.payload.turnId === 'turn-cancel-cot' && m.payload.errorCode === 'cancelled',
    ));

    const cancelledCotEntries = parseOsc777Markers(r.h.stdout)
      .filter(m => m.kind === 'cot' && m.payload.turnId === 'turn-cancel-cot')
      .flatMap(m => m.payload.entries as Array<Record<string, unknown>>);
    expect(cancelledCotEntries.some(e => e.kind === 'thinking' && e.text === '挂起前的思考。')).toBe(true);
    expect(cancelledCotEntries.some(e => e.kind === 'tool_call' && e.id === 'tc-hang' && e.name === 'bash')).toBe(true);
    expect(cancelledCotEntries.some(e => e.kind === 'tool_result' && e.id === 'tc-hang')).toBe(false);
    // Exact-entry negatives miss the collector coalescing a held tail with a
    // late chunk into one merged entry; assert the forbidden boundary text is
    // absent from the whole wire payload of the cancelled turn.
    const cancelledCotWire = JSON.stringify(cancelledCotEntries);
    expect(cancelledCotWire).not.toContain('未到边界的尾部思考');
    expect(cancelledCotWire).not.toContain('取消后晚到的泄露思考');

    // Follow-up turn starts a fresh generation via beginTurn() and streams CoT cleanly.
    r.sendFrame({ type: 'prompt', text: 'cot-rich', turnId: 'turn-after-cancel-cot', dispatchAttempt: 1 });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(
      m => m.kind === 'final' && m.payload.turnId === 'turn-after-cancel-cot',
    ));
    const nextCotEntries = parseOsc777Markers(r.h.stdout)
      .filter(m => m.kind === 'cot' && m.payload.turnId === 'turn-after-cancel-cot')
      .flatMap(m => m.payload.entries as Array<Record<string, unknown>>);
    expect(nextCotEntries.some(e => e.kind === 'tool_call' && e.id === 'tc-edit-1')).toBe(true);
    expect(nextCotEntries.some(e => e.kind === 'tool_result' && e.result === 'edit src/app.ts (+1/-1)')).toBe(true);
  });

  it('fences CoT on turn_budget_exhausted without flushing unclosed tool results or buffered thoughts', async () => {
    // A 2s budget (instead of 150ms) lets the fixture's immediate CoT updates
    // land before the budget fires; the positive wait below proves CoT existed
    // so the negative assertions cannot pass on a turn that produced nothing.
    const r = startRunner(['--turn-timeout-ms', '2000']);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));

    r.sendFrame({ type: 'prompt', text: 'hang-with-cot', turnId: 'turn-budget-cot', dispatchAttempt: 1 });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(
      m => m.kind === 'cot' && m.payload.turnId === 'turn-budget-cot'
        && m.payload.entries?.some((e: Record<string, unknown>) => e.kind === 'tool_call' && e.id === 'tc-hang'),
    ));
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(
      m => m.kind === 'final' && m.payload.turnId === 'turn-budget-cot' && m.payload.errorCode === 'turn_budget_exhausted',
    ));

    const budgetCotEntries = parseOsc777Markers(r.h.stdout)
      .filter(m => m.kind === 'cot' && m.payload.turnId === 'turn-budget-cot')
      .flatMap(m => m.payload.entries as Array<Record<string, unknown>>);
    expect(budgetCotEntries.some(e => e.kind === 'tool_result' && e.id === 'tc-hang')).toBe(false);
    // Substring check also catches a buffered tail coalesced into a flush entry.
    expect(JSON.stringify(budgetCotEntries)).not.toContain('未到边界的尾部思考');
  }, HEAVY_TEST_TIMEOUT_MS);

  it('keeps CoT clean across /compact and rejects frames with present-but-invalid identity fail-closed', async () => {
    const r = startRunner();
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));

    // Run a CoT-rich turn, then /compact; the compact turn carries no CoT.
    r.sendFrame({ type: 'prompt', text: 'cot-rich', turnId: 'turn-before-compact', dispatchAttempt: 1 });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(
      m => m.kind === 'final' && m.payload.turnId === 'turn-before-compact',
    ));

    r.sendFrame({ type: 'compact', turnId: 'compact-1' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(
      m => m.kind === 'final' && m.payload.turnId === 'compact-1',
    ));
    const compactCot = parseOsc777Markers(r.h.stdout)
      .filter(m => m.kind === 'cot' && m.payload.turnId === 'compact-1');
    expect(compactCot).toHaveLength(0);

    const finalsBeforeMalformed = parseOsc777Markers(r.h.stdout).filter(m => m.kind === 'final').length;

    // Present-but-invalid identity is a protocol violation: the whole frame is
    // rejected at the frame boundary (no queued turn, no CoT/final) instead of
    // stripping the identity and letting the worker attribute identity-less
    // markers to the active legitimate turn. The frames isolate each guard so
    // either validator can be mutation-killed independently: the first has a
    // blank turnId with a VALID attempt (only the turnId guard fires), the
    // second has a valid turnId with a negative attempt (only the attempt
    // guard), and the third has a valid primary turnId but a blank reply alias
    // (every present identity key is validated before primary-first selection).
    r.sendFrame({ type: 'prompt', text: 'cot-rich', turnId: '   ', dispatchAttempt: 1 });
    r.sendFrame({ type: 'prompt', text: 'cot-rich', turnId: 'turn-bad-attempt', dispatchAttempt: -1 });
    r.sendFrame({ type: 'prompt', text: 'cot-rich', turnId: 'turn-primary-ok', replyTurnId: '   ' });
    await waitFor(() => {
      const diagnostics = r.h.stdout.match(/\[Qoder CLI\] invalid input frame/g);
      return (diagnostics?.length ?? 0) >= 3;
    });
    // Give a wrongly-queued turn time to emit markers if the guard is absent.
    await new Promise(resolve => setTimeout(resolve, 600));

    const markersAfterMalformed = parseOsc777Markers(r.h.stdout);
    expect(markersAfterMalformed.filter(m => m.kind === 'final')).toHaveLength(finalsBeforeMalformed);
    expect(markersAfterMalformed.some(m => m.kind === 'cot' && m.payload.turnId === undefined)).toBe(false);
    expect(markersAfterMalformed.some(m => m.kind === 'final' && m.payload.turnId === undefined)).toBe(false);

    // The runner stays healthy after rejecting malformed frames: a valid turn
    // streams CoT and settles with its identity intact.
    r.sendFrame({ type: 'prompt', text: 'cot-rich', turnId: 'turn-after-malformed', dispatchAttempt: 1 });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(
      m => m.kind === 'final' && m.payload.turnId === 'turn-after-malformed',
    ));
    const recoveryCot = parseOsc777Markers(r.h.stdout)
      .filter(m => m.kind === 'cot' && m.payload.turnId === 'turn-after-malformed')
      .flatMap(m => m.payload.entries as Array<Record<string, unknown>>);
    expect(recoveryCot.some(e => e.kind === 'tool_call' && e.id === 'tc-edit-1')).toBe(true);
    expect(recoveryCot.some(e => e.kind === 'tool_result' && e.result === 'edit src/app.ts (+1/-1)')).toBe(true);
  }, HEAVY_TEST_TIMEOUT_MS);

  it('deduplicates repeated --add-dir flags, forwards them on resume/fork, and rejects flag-like or control-char --add-dir', async () => {
    const f = createFixture();
    const extraA = join(f.root, 'extra-a');
    const extraB = join(f.root, 'extra-b');
    mkdirSync(extraA, { recursive: true });
    mkdirSync(extraB, { recursive: true });

    const r = startRunner(
      [
        '--native-session-id', 'qoder-resume-add-dir',
        '--add-dir', extraA,
        '--add-dir', extraA,
        '--add-dir', extraB,
      ],
      { existingFixture: f },
    );

    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'message', content: 'ping', replyTurnId: 'turn-add-dir-resume', replyDispatchAttempt: 1 });
    await waitForTurnSettled(() => r.h.stdout, 'turn-add-dir-resume');

    r.h.child.kill('SIGTERM');
    await r.h.closed;

    const log = readLog(r.h.log);
    const spawnEntry = log.find(e => e.type === 'spawn');
    expect(spawnEntry?.args).toEqual([
      '--acp',
      '--config-dir', join(f.root, 'qoder-cfg'),
      '--add-dir', extraA,
      '--add-dir', extraB,
    ]);
    const resumeRpc = log.find(e => e.type === 'rpc' && e.msg.method === 'session/resume');
    expect(resumeRpc?.msg.params.additionalDirectories).toEqual([extraA, extraB]);

    // Reject flag-like and control-char --add-dir fail-closed with exit code 2.
    const badFlag = startRunner(['--add-dir', '-injected'], { existingFixture: f });
    expect((await badFlag.h.closed).code).toBe(2);
    const badControl = startRunner(['--add-dir', `${extraA}\n/evil`], { existingFixture: f });
    expect((await badControl.h.closed).code).toBe(2);
  }, HEAVY_TEST_TIMEOUT_MS);

  it('startMockAskServer returns 400 on empty or malformed JSON without unhandled rejection and still serves valid Ask requests', async () => {
    const unhandledRejections: unknown[] = [];
    const uncaughtExceptions: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => { unhandledRejections.push(reason); };
    const onUncaughtException = (err: unknown) => { uncaughtExceptions.push(err); };
    process.on('unhandledRejection', onUnhandledRejection);
    process.on('uncaughtException', onUncaughtException);

    try {
      const askServer = await startMockAskServer(body => ({
        answers: [[String(body.questions?.[0]?.prompt ?? 'ok')]],
      }));

      // (a) Empty POST body returns 400 and does not pollute recorded valid requests.
      const emptyRes = await fetch(`${askServer.url}/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '',
      });
      expect(emptyRes.status).toBe(400);
      expect(await emptyRes.json()).toMatchObject({ error: 'empty_body' });

      // (b) Truncated/malformed JSON returns 400 and does not pollute recorded valid requests.
      const badJsonRes = await fetch(`${askServer.url}/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{bad',
      });
      expect(badJsonRes.status).toBe(400);
      expect(await badJsonRes.json()).toMatchObject({ error: 'invalid_json' });

      expect(askServer.requests).toHaveLength(0);
      expect(askServer.diagnostics).toEqual([
        expect.objectContaining({ kind: 'empty_body', rawBody: '' }),
        expect.objectContaining({ kind: 'invalid_json', rawBody: '{bad' }),
      ]);

      // (c) Subsequent valid Ask request on the same mock server succeeds normally.
      const validPayload = { questions: [{ prompt: 'staging' }] };
      const okRes = await fetch(`${askServer.url}/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(validPayload),
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({
        kind: 'answered',
        answers: [['staging']],
        by: 'ou_tester',
        comment: null,
        timedOut: false,
      });
      expect(askServer.requests).toEqual([validPayload]);

      // Yield briefly to ensure no deferred unhandled rejection fires.
      await new Promise(r => setTimeout(r, 20));
      expect(unhandledRejections).toEqual([]);
      expect(uncaughtExceptions).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      process.off('uncaughtException', onUncaughtException);
    }
  });
});
