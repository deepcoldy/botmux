import { spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createQodercliAdapter } from '../src/adapters/cli/qodercli.js';
import { RunnerControlDecoder, RunnerControlWriter } from '../src/adapters/cli/runner-control-channel.js';
import { isCodexAppCliId } from '../src/adapters/cli/types.js';
import { resolveCodexAppFinalTurnIdentity } from '../src/adapters/cli/codex-app-turn.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { InflightInputTracker } from '../src/core/inflight-input-tracker.js';
import { isNativeGatewayCoreProcess } from '../src/core/runtime-mode.js';
import { classifyPreviousTurnDispatch, cliWaitDeliveryKind } from '../src/core/wait-dispatch.js';
import { normalizeAtomcodeCotMarker } from '../src/services/atomcode-cot.js';
import { bridgePostText } from '../src/services/bridge-fallback-gate.js';
import { normalizeFinalUsage } from '../src/services/codex-app-runner-protocol.js';
import { normalizeDshCotMarker } from '../src/services/dsh-cot.js';
import { MinimaxFinalReceiver, writeMinimaxFinal } from '../src/services/minimax-final-control.js';
import { normalizeQoderCotMarker } from '../src/services/qoder-cot.js';
import { appRunnerSilenceDisposition, runnerFinalOutcome } from '../src/services/runner-final-outcome.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { pendingInputAllowsTypeAhead } from '../src/utils/pending-input-queue.js';
import { ProgramStatusFramingStream, type ProgramStatusEvent } from '../src/utils/program-status-parser.js';
import { resolvePtyInputPolicy } from '../src/utils/pty-input-policy.js';
import { killProcessTree } from './helpers/process-tree.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const HEAVY_TEST_TIMEOUT_MS = 60_000;

const FAKE_QUEUEING_QODER_ACP = `
import { appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.QODER_QUEUE_TEST_LOG;
const scenario = process.env.QODER_QUEUE_SCENARIO ?? 'native';
const releaseFile = process.env.QODER_QUEUE_RELEASE;
const cotReleaseFile = process.env.QODER_QUEUE_COT_RELEASE;

const log = (entry) => {
  if (!logFile) return;
  appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + '\\n');
};
const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
};
const sendBatch = (objs) => {
  process.stdout.write(objs.map(obj => JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n').join(''));
};

log({ type: 'spawn', pid: process.pid, scenario });

let sessionId = 'qoder-queue-sess-1';
let mode = 'yolo';
let model = 'qoder-pro';
let effort = 'medium';
let inFlight = []; // [{ id, text, releaseTimer, settled }]
let cancelCount = 0;

const MODES = [
  { id: 'default', name: 'Default' },
  { id: 'acceptEdits', name: 'Accept Edits' },
  { id: 'auto', name: 'Auto' },
  { id: 'dontAsk', name: 'Dont Ask' },
  { id: 'yolo', name: 'YOLO' },
];
const MODELS = ['qoder-pro', 'qoder-lite'];
const EFFORTS = [
  { value: 'low', name: 'Low' },
  { value: 'medium', name: 'Medium' },
  { value: 'high', name: 'High' },
];

function buildConfigOptions() {
  return [
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: MODELS.map(m => ({ value: m, name: m })),
    },
    {
      id: 'mode',
      category: 'mode',
      type: 'select',
      currentValue: mode,
      options: MODES.map(m => ({ value: m.id, name: m.name })),
    },
    {
      id: 'reasoning_effort',
      category: 'thought_level',
      type: 'select',
      currentValue: effort,
      options: EFFORTS,
    },
  ];
}

function envelope() {
  return {
    sessionId,
    modes: { currentModeId: mode, availableModes: MODES },
    models: {
      currentModelId: model,
      availableModels: MODELS.map(m => ({ modelId: m, name: m })),
    },
    configOptions: buildConfigOptions(),
  };
}

function sendUpdate(update) {
  send({ method: 'session/update', params: { sessionId, update } });
}

function extractText(params) {
  const first = Array.isArray(params?.prompt) ? params.prompt[0] : undefined;
  return first?.type === 'text' ? first.text : '';
}

function startHeadIfIdle() {
  if (inFlight.length === 0) return;
  const head = inFlight[0];
  if (head.started) return;
  head.started = true;
  log({ type: 'head_start', id: head.id, text: head.text, depth: inFlight.length });

  if (head.text === 'crash-now') {
    setTimeout(() => {
      log({ type: 'crash_exit', id: head.id });
      process.exit(1);
    }, 60);
    return;
  }

  // Split-event promotion probe: settle T1, then wait for the test to observe
  // T1 final before emitting T2 CoT in a separate stdout event. This pins that
  // the T2 buffered running line is flushed at promotion (after T1 final)
  // rather than deferred until T2 itself settles.
  if (scenario === 'split-cot') {
    const releaseTimer = setInterval(() => {
      if (!releaseFile || !existsSync(releaseFile)) return;
      clearInterval(releaseTimer);
      head.settled = true;
      inFlight.shift();
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:split-t1' } });
      send({ id: head.id, result: { stopReason: 'end_turn' } });
      const cotTimer = setInterval(() => {
        if (!cotReleaseFile || !existsSync(cotReleaseFile)) return;
        clearInterval(cotTimer);
        const next = inFlight[0];
        if (!next) return;
        sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thought:split-t2' } });
        sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:split-t2' } });
        send({ id: next.id, result: { stopReason: 'end_turn' } });
        inFlight.shift();
      }, 10);
    }, 10);
    return;
  }

  if (head.text.startsWith('wait-release:')) {
    const label = head.text.slice('wait-release:'.length);
    sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking-' + label } });
    head.releaseTimer = setInterval(() => {
      if (releaseFile && existsSync(releaseFile)) {
        clearInterval(head.releaseTimer);
        head.releaseTimer = null;
        if (head.settled) return;
        head.settled = true;
        inFlight.shift();
        if (scenario === 'same-chunk-cot' && inFlight.length > 0) {
          const next = inFlight[0];
          next.started = true;
          next.settled = true;
          inFlight.shift();
          const nextLabel = next.text;
          log({ type: 'same_chunk_burst', headId: head.id, nextId: next.id });
          sendBatch([
            {
              method: 'session/update',
              params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + label } } },
            },
            { id: head.id, result: { stopReason: 'end_turn' } },
            {
              method: 'session/update',
              params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking-' + nextLabel } } },
            },
            {
              method: 'session/update',
              params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + nextLabel } } },
            },
            { id: next.id, result: { stopReason: 'end_turn' } },
          ]);
          startHeadIfIdle();
          return;
        }
        sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + label + '|mode=' + mode + '|model=' + model + '|effort=' + effort } });
        send({ id: head.id, result: { stopReason: 'end_turn' } });
        startHeadIfIdle();
      }
    }, 10);
    return;
  }

  const delayMatch = /^delay:(\\d+):(.*)$/.exec(head.text);
  if (delayMatch) {
    const ms = Number(delayMatch[1]);
    const label = delayMatch[2];
    sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thought:' + label } });
    head.releaseTimer = setTimeout(() => {
      head.releaseTimer = null;
      if (head.settled) return;
      head.settled = true;
      inFlight.shift();
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + label + '|mode=' + mode + '|model=' + model + '|effort=' + effort } });
      send({ id: head.id, result: { stopReason: 'end_turn' } });
      startHeadIfIdle();
    }, ms);
    return;
  }

  // Immediate completion
  head.settled = true;
  inFlight.shift();
  sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + head.text + '|mode=' + mode + '|model=' + model + '|effort=' + effort } });
  send({ id: head.id, result: { stopReason: 'end_turn' } });
  startHeadIfIdle();
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ type: 'rpc', method: msg.method, id: msg.id ?? null, params: msg.params ?? null, inFlightCount: inFlight.length });

  if (msg.method === 'initialize') {
    const supportsQueueing = scenario !== 'no-queueing';
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'qodercli', version: supportsQueueing ? '1.1.104' : '1.0.0' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, fork: {}, list: {}, close: {}, delete: {} },
          ...(supportsQueueing ? { _meta: { qoder: { promptQueueing: true } } } : {}),
        },
      },
    });
    return;
  }

  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    if (msg.method === 'session/resume' && msg.params?.sessionId) {
      sessionId = msg.params.sessionId;
    }
    send({ id: msg.id, result: envelope() });
    return;
  }

  if (msg.method === 'session/set_mode') {
    mode = msg.params.modeId;
    sendUpdate({ sessionUpdate: 'current_mode_update', currentModeId: mode });
    send({ id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/set_model') {
    model = msg.params.modelId;
    sendUpdate({ sessionUpdate: 'config_option_update', configOptions: buildConfigOptions() });
    send({ id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/set_config_option') {
    if (msg.params.configId === 'reasoning_effort') effort = msg.params.value;
    sendUpdate({ sessionUpdate: 'config_option_update', configOptions: buildConfigOptions() });
    send({ id: msg.id, result: { configOptions: buildConfigOptions() } });
    return;
  }

  if (msg.method === 'session/close') {
    send({ id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/cancel') {
    cancelCount += 1;
    log({ type: 'cancel', cancelCount, pendingIds: inFlight.map(t => t.id) });
    if (inFlight.length === 0) return;

    // Mimic real qodercli 1.1.104: settle queued prompts (index >= 1) BEFORE head settles!
    const head = inFlight[0];
    const queued = inFlight.slice(1);
    if (head.releaseTimer) {
      clearInterval(head.releaseTimer);
      clearTimeout(head.releaseTimer);
      head.releaseTimer = null;
    }
    for (const q of queued) {
      if (q.releaseTimer) {
        clearInterval(q.releaseTimer);
        clearTimeout(q.releaseTimer);
        q.releaseTimer = null;
      }
      q.settled = true;
    }
    inFlight = [head];

    // Emit queued cancellations FIRST (out-of-order relative to head!)
    for (const q of queued) {
      send({ id: q.id, result: { stopReason: 'cancelled' } });
    }

    const headCancelDelayMs = scenario === 'cancel-grace-window' ? 220 : 40;
    setTimeout(() => {
      if (head.settled) return;
      head.settled = true;
      inFlight = inFlight.filter(t => t !== head);
      send({ id: head.id, result: { stopReason: 'cancelled' } });
      startHeadIfIdle();
    }, headCancelDelayMs);
    return;
  }

  if (msg.method === 'session/prompt') {
    const text = extractText(msg.params);
    // Dynamic fallback scenario: advertise promptQueueing=true, but reject concurrent prompt with RPC busy error.
    if (scenario === 'busy-fallback' && inFlight.length > 0) {
      log({ type: 'busy_reject', id: msg.id, text });
      send({
        id: msg.id,
        error: { code: -32000, message: 'session busy: prompt already running' },
      });
      return;
    }
    inFlight.push({ id: msg.id, text, started: false, settled: false, releaseTimer: null });
    startHeadIfIdle();
    return;
  }
});
`;

interface RunnerHandle {
  child: ChildProcessWithoutNullStreams;
  stdout: string;
  stderr: string;
  log: string;
  releaseFile: string;
  cotReleaseFile: string;
  sendFrame: (frame: Record<string, unknown>) => void;
  release: () => void;
  releaseCot: () => void;
}

const tempDirs: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

function makeTempDir(prefix = 'botmux-qoder-queue-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeQoderBin(dir: string): string {
  const scriptPath = join(dir, 'fake-qoder-queue-acp.mjs');
  writeFileSync(scriptPath, FAKE_QUEUEING_QODER_ACP, 'utf8');
  const wrapperPath = join(dir, 'qodercli');
  writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
  chmodSync(wrapperPath, 0o755);
  return wrapperPath;
}

function startRunner(opts: {
  scenario?: string;
  extraArgs?: string[];
  extraEnv?: NodeJS.ProcessEnv;
  executable?: string;
  configDir?: string;
  cwd?: string;
} = {}): RunnerHandle {
  const dir = makeTempDir('botmux-qoder-runner-queue-');
  const bin = opts.executable ?? makeFakeQoderBin(dir);
  const log = join(dir, 'acp.jsonl');
  const releaseFile = join(dir, 'release.flag');
  const cotReleaseFile = join(dir, 'cot-release.flag');
  const cwd = opts.cwd ?? join(dir, 'work');
  const configDir = opts.configDir ?? join(dir, 'qoder-config');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const args = [
    '--qoder-bin', bin,
    '--cwd', cwd,
    '--config-dir', configDir,
    ...(opts.extraArgs ?? []),
  ];

  const child = spawnTsScript(resolve('src/qoder-runner.ts'), args, {
    env: {
      ...process.env,
      QODER_QUEUE_TEST_LOG: log,
      QODER_QUEUE_SCENARIO: opts.scenario ?? 'native',
      QODER_QUEUE_RELEASE: releaseFile,
      QODER_QUEUE_COT_RELEASE: cotReleaseFile,
      ...(opts.extraEnv ?? {}),
    },
  }) as ChildProcessWithoutNullStreams;
  children.push(child);

  const handle: RunnerHandle = {
    child,
    stdout: '',
    stderr: '',
    log,
    releaseFile,
    cotReleaseFile,
    sendFrame(frame) {
      const encoded = Buffer.from(JSON.stringify(frame), 'utf8').toString('base64');
      child.stdin.write(`::botmux-qodercli:${encoded}\n`);
    },
    release() {
      writeFileSync(releaseFile, 'go\n', 'utf8');
    },
    releaseCot() {
      writeFileSync(cotReleaseFile, 'go\n', 'utf8');
    },
  };
  child.stdout.on('data', chunk => { handle.stdout += chunk.toString('utf8'); });
  child.stderr.on('data', chunk => { handle.stderr += chunk.toString('utf8'); });
  return handle;
}

function readLog(logPath: string): Array<Record<string, any>> {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function parseOsc777Markers(stdout: string): Array<{ kind: string; payload: Record<string, any>; index: number }> {
  const re = /\x1b\]777;botmux:([a-z0-9_-]+):([A-Za-z0-9+/=]+)\x07/g;
  const out: Array<{ kind: string; payload: Record<string, any>; index: number }> = [];
  for (let match = re.exec(stdout); match; match = re.exec(stdout)) {
    out.push({
      kind: match[1]!,
      payload: JSON.parse(Buffer.from(match[2]!, 'base64').toString('utf8')),
      index: match.index,
    });
  }
  return out;
}

function parseOsc7501Events(stdout: string): ProgramStatusEvent[] {
  const parser = new ProgramStatusFramingStream();
  const events: ProgramStatusEvent[] = [];
  for (const part of parser.feed(stdout)) {
    if (part.type === 'status') events.push(part.event);
  }
  return events;
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function resolveRealQoderAuthDir(): string | undefined {
  const override = process.env.QODER_E2E_AUTH_DIR?.trim();
  const candidates = [
    ...(override ? [override] : []),
    join(homedir(), '.qoder', '.auth'),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'user')) || existsSync(join(candidate, 'token'))) {
      return candidate;
    }
  }
  return undefined;
}

function canRunRealQoderE2E(): boolean {
  if (!resolveRealQoderAuthDir()) return false;
  const probe = spawnSync('qodercli', ['--version'], { stdio: 'pipe', timeout: 5_000 });
  return probe.status === 0;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      await killProcessTree(child).catch(() => {});
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('qoder-runner native promptQueueing pipelining, FIFO settlement, barriers, and fallback', () => {
  it('pipelines T2 behind T1 on promptQueueing, delays T2 budget/CoT/running… until T1 finishes, and preserves wire order', async () => {
    // T1 takes 350ms, T2 takes 350ms -> total 700ms > 550ms turn budget!
    // Because T2's budget is armed ONLY in onActivated (after T1 finishes), NEITHER turn times out.
    const r = startRunner({
      scenario: 'native',
      extraArgs: ['--turn-timeout-ms', '550'],
    });
    await waitFor(() => parseOsc7501Events(r.stdout).some(e => e.state === 'idle'), 15_000, 'boot idle');

    // Warm the connection first so promptQueueing is already known on T1 launch.
    r.sendFrame({ type: 'prompt', text: 'warmup', turnId: 'turn-warm', dispatchAttempt: 1 });
    await waitFor(() => parseOsc7501Events(r.stdout).filter(e => e.state === 'idle').length >= 2, 15_000, 'warmup idle');

    const prevIdleCount = parseOsc7501Events(r.stdout).filter(e => e.state === 'idle').length;
    const prevRunningCount = (r.stdout.match(/\[Qoder CLI\] running…/g) ?? []).length;

    r.sendFrame({ type: 'prompt', text: 'delay:350:alpha', turnId: 'turn-t1', dispatchAttempt: 1 });
    r.sendFrame({ type: 'prompt', text: 'delay:350:beta', turnId: 'turn-t2', dispatchAttempt: 1 });

    // Both session/prompt RPCs must reach ACP concurrently (native pipelining)!
    await waitFor(() => {
      const promptRpcs = readLog(r.log).filter(e => e.type === 'rpc' && e.method === 'session/prompt');
      return promptRpcs.length >= 3; // warmup + t1 + t2
    }, 10_000, 'pipelined session/prompt RPCs');

    const promptRpcs = readLog(r.log).filter(e => e.type === 'rpc' && e.method === 'session/prompt');
    // T2 arrived on the ACP wire while T1 was still in flight!
    expect(promptRpcs[2]!.inFlightCount).toBe(1);

    // While T1 is still executing, T2 must NOT have printed `[Qoder CLI] running…` yet.
    expect((r.stdout.match(/\[Qoder CLI\] running…/g) ?? []).length).toBe(prevRunningCount + 1);

    await waitFor(
      () => parseOsc7501Events(r.stdout).filter(e => e.state === 'idle').length > prevIdleCount,
      15_000,
      'batch idle',
    );

    const markers = parseOsc777Markers(r.stdout);
    const finals = markers.filter(m => m.kind === 'final' && (m.payload.turnId === 'turn-t1' || m.payload.turnId === 'turn-t2'));
    expect(finals.map(f => f.payload.turnId)).toEqual(['turn-t1', 'turn-t2']);
    expect(finals[0]!.payload.errorCode).toBeUndefined();
    expect(finals[1]!.payload.errorCode).toBeUndefined();
    expect(finals[0]!.payload.content).toContain('reply:alpha');
    expect(finals[1]!.payload.content).toContain('reply:beta');

    // T2 CoT must appear strictly AFTER T1 final and BEFORE T2 final.
    const t1FinalIdx = finals[0]!.index;
    const t2FinalIdx = finals[1]!.index;
    const t2Cots = markers.filter(m => m.kind === 'cot' && m.payload.turnId === 'turn-t2');
    expect(t2Cots.length).toBeGreaterThan(0);
    for (const c of t2Cots) {
      expect(c.index).toBeGreaterThan(t1FinalIdx);
      expect(c.index).toBeLessThan(t2FinalIdx);
    }

    // Single working -> single idle across both pipelined turns (no premature idle between T1 and T2).
    const statusEvents = parseOsc7501Events(r.stdout).map(e => e.state);
    expect(statusEvents).toEqual(['idle', 'working', 'idle', 'working', 'idle']);
    // `[Qoder CLI] running…` was printed once for T1 and once for T2 (2 total for the batch).
    expect((r.stdout.match(/\[Qoder CLI\] running…/g) ?? []).length).toBe(prevRunningCount + 2);
  }, HEAVY_TEST_TIMEOUT_MS);

  it('orders T1 final strictly before T2 CoT and T2 final even when ACP emits P1 response + P2 updates in one stdout burst', async () => {
    const r = startRunner({ scenario: 'same-chunk-cot' });
    await waitFor(() => parseOsc7501Events(r.stdout).some(e => e.state === 'idle'), 15_000, 'boot idle');

    // Cold-start T1 + T2 back-to-back: once T1 opens & activates, T2 pipelines immediately behind T1.
    r.sendFrame({ type: 'prompt', text: 'wait-release:first', turnId: 'turn-burst-1', dispatchAttempt: 1 });
    r.sendFrame({ type: 'prompt', text: 'second', turnId: 'turn-burst-2', dispatchAttempt: 1 });

    await waitFor(() => {
      const promptRpcs = readLog(r.log).filter(e => e.type === 'rpc' && e.method === 'session/prompt');
      return promptRpcs.length === 2;
    }, 10_000, 'both prompts pipelined');

    r.release();
    await waitFor(() => parseOsc7501Events(r.stdout).filter(e => e.state === 'idle').length >= 2, 15_000, 'burst idle');

    const markers = parseOsc777Markers(r.stdout);
    const f1 = markers.find(m => m.kind === 'final' && m.payload.turnId === 'turn-burst-1')!;
    const f2 = markers.find(m => m.kind === 'final' && m.payload.turnId === 'turn-burst-2')!;
    const c1 = markers.filter(m => m.kind === 'cot' && m.payload.turnId === 'turn-burst-1');
    const c2 = markers.filter(m => m.kind === 'cot' && m.payload.turnId === 'turn-burst-2');

    expect(f1).toBeDefined();
    expect(f2).toBeDefined();
    expect(c1.length).toBeGreaterThan(0);
    expect(c2.length).toBeGreaterThan(0);
    expect(f1.index).toBeLessThan(f2.index);
    for (const c of c1) expect(c.index).toBeLessThan(f1.index);
    for (const c of c2) {
      expect(c.index).toBeGreaterThan(f1.index);
      expect(c.index).toBeLessThan(f2.index);
    }
  }, HEAVY_TEST_TIMEOUT_MS);

  it('flushes promoted T2 buffered running line before a later separate-event T2 CoT', async () => {
    // Regression for the promotion flush: after final(T1) shifts T1 out, T2's
    // `[Qoder CLI] running…` was buffered while T1 was still head. If the
    // promotion flush is removed, that line is deferred to T2 settlement and
    // lands AFTER T2's CoT that arrives in a later stdout event — an intra-turn
    // reorder. The fake is gated on observing final(T1) before emitting T2 CoT.
    const r = startRunner({ scenario: 'split-cot' });
    await waitFor(() => parseOsc7501Events(r.stdout).some(e => e.state === 'idle'), 15_000, 'boot idle');

    r.sendFrame({ type: 'prompt', text: 'split-t1', turnId: 'turn-split-1', dispatchAttempt: 1 });
    r.sendFrame({ type: 'prompt', text: 'split-t2', turnId: 'turn-split-2', dispatchAttempt: 1 });
    await waitFor(() => {
      const promptRpcs = readLog(r.log).filter(e => e.type === 'rpc' && e.method === 'session/prompt');
      return promptRpcs.length === 2;
    }, 10_000, 'both prompts pipelined');

    r.release();
    // Wait until final(T1) bytes are out (T1 slot shifted), then release T2 CoT.
    await waitFor(
      () => parseOsc777Markers(r.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-split-1'),
      15_000,
      'T1 final observed',
    );
    r.releaseCot();

    await waitFor(
      () => parseOsc777Markers(r.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-split-2'),
      15_000,
      'T2 final observed',
    );
    await new Promise(resolveDelay => setTimeout(resolveDelay, 100));

    const markers = parseOsc777Markers(r.stdout);
    const t1Final = markers.find(m => m.kind === 'final' && m.payload.turnId === 'turn-split-1')!;
    const t2Final = markers.find(m => m.kind === 'final' && m.payload.turnId === 'turn-split-2')!;
    const t2Cot = markers.find(m => m.kind === 'cot' && m.payload.turnId === 'turn-split-2')!;
    expect(t2Cot).toBeDefined();

    const firstRunning = r.stdout.indexOf('[Qoder CLI] running…');
    const t2Running = r.stdout.indexOf('[Qoder CLI] running…', firstRunning + 1);
    expect(firstRunning).toBeGreaterThan(-1);
    expect(t2Running).toBeGreaterThan(-1);
    // T1 final precedes T2 running; T2 running precedes the separately-arrived T2 CoT.
    expect(t1Final.index).toBeLessThan(t2Running);
    expect(t2Running).toBeLessThan(t2Cot.index);
    expect(t2Cot.index).toBeLessThan(t2Final.index);
  }, HEAVY_TEST_TIMEOUT_MS);

  it('emits final(T1) strictly before final(T2) on out-of-order ACP queued cancel, cancels local queue T3 in FIFO order, and runs post-stop T4 cleanly', async () => {
    const r = startRunner({ scenario: 'native' });
    await waitFor(() => parseOsc7501Events(r.stdout).some(e => e.state === 'idle'), 15_000, 'boot idle');

    // 1. Send T1 (held on releaseFile) + T2 (pipelined to ACP).
    r.sendFrame({ type: 'prompt', text: 'wait-release:t1', turnId: 'turn-stop-1', dispatchAttempt: 1 });
    r.sendFrame({ type: 'prompt', text: 'wait-release:t2', turnId: 'turn-stop-2', dispatchAttempt: 1 });
    await waitFor(() => {
      const promptRpcs = readLog(r.log).filter(e => e.type === 'rpc' && e.method === 'session/prompt');
      return promptRpcs.length === 2;
    }, 10_000, 'T1 + T2 pipelined on ACP');

    // 2. Introduce a deferred /mode barrier, then enqueue T3 so T3 stays parked in runner-local queue[].
    r.sendFrame({ type: 'mode', requestId: 'mode-barrier-1', mode: 'default' });
    await waitFor(
      () => parseOsc777Markers(r.stdout).some(m => m.kind === 'mode_result' && m.payload.requestId === 'mode-barrier-1' && m.payload.status === 'future_only'),
      10_000,
      'deferred mode future_only',
    );
    r.sendFrame({ type: 'prompt', text: 'local-t3', turnId: 'turn-stop-3', dispatchAttempt: 1 });
    await new Promise(resolveDelay => setTimeout(resolveDelay, 60));

    // Confirm T3 was NOT sent to ACP (only T1 + T2 on wire).
    expect(readLog(r.log).filter(e => e.type === 'rpc' && e.method === 'session/prompt')).toHaveLength(2);

    // 3. Send Ctrl-C (\x03): fake ACP settles P2 cancelled BEFORE P1 settles!
    r.child.stdin.write('\x03');

    await waitFor(() => parseOsc7501Events(r.stdout).filter(e => e.state === 'idle').length >= 2, 15_000, 'post-stop idle');

    const finals = parseOsc777Markers(r.stdout).filter(m => m.kind === 'final');
    expect(finals.map(f => ({ turnId: f.payload.turnId, errorCode: f.payload.errorCode }))).toEqual([
      { turnId: 'turn-stop-1', errorCode: 'cancelled' },
      { turnId: 'turn-stop-2', errorCode: 'cancelled' },
      { turnId: 'turn-stop-3', errorCode: 'cancelled' },
    ]);
    // Strict byte ordering: T1 < T2 < T3 < idle!
    expect(finals[0]!.index).toBeLessThan(finals[1]!.index);
    expect(finals[1]!.index).toBeLessThan(finals[2]!.index);
    expect(r.stdout.lastIndexOf('\x1b]7501;state=idle:app=qodercli\x07')).toBeGreaterThan(finals[2]!.index);

    // 4. Brand-new post-stop T4 executes cleanly (with deferred mode 'default' applied!).
    r.sendFrame({ type: 'prompt', text: 'after-stop', turnId: 'turn-after-stop', dispatchAttempt: 1 });
    await waitFor(
      () => parseOsc777Markers(r.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-after-stop'),
      15_000,
      'T4 settled',
    );
    const f4 = parseOsc777Markers(r.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-after-stop')!;
    expect(f4.payload.errorCode).toBeUndefined();
    expect(f4.payload.content).toContain('reply:after-stop|mode=default');
  }, HEAVY_TEST_TIMEOUT_MS);

  it('does NOT cancel a brand-new post-stop turn that arrives during T1 cancel grace window', async () => {
    const r = startRunner({ scenario: 'cancel-grace-window' });
    await waitFor(() => parseOsc7501Events(r.stdout).some(e => e.state === 'idle'), 15_000, 'boot idle');

    r.sendFrame({ type: 'prompt', text: 'wait-release:c1', turnId: 'turn-grace-1', dispatchAttempt: 1 });
    r.sendFrame({ type: 'prompt', text: 'wait-release:c2', turnId: 'turn-grace-2', dispatchAttempt: 1 });
    await waitFor(() => {
      const promptRpcs = readLog(r.log).filter(e => e.type === 'rpc' && e.method === 'session/prompt');
      return promptRpcs.length === 2;
    }, 10_000, 'c1 + c2 pipelined');

    // Trigger \x03 -> fake ACP delays c1's cancel response by 220ms.
    r.child.stdin.write('\x03');
    await waitFor(() => readLog(r.log).some(e => e.type === 'cancel'), 10_000, 'cancel reached ACP');

    // Send a brand-new turn WHILE c1 is still draining its cancel grace window!
    r.sendFrame({ type: 'prompt', text: 'fresh-post-stop', turnId: 'turn-grace-post', dispatchAttempt: 1 });

    await waitFor(
      () => parseOsc777Markers(r.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-grace-post'),
      15_000,
      'post-stop turn completed',
    );
    await waitFor(() => parseOsc7501Events(r.stdout).filter(e => e.state === 'idle').length >= 2, 15_000, 'idle after post-stop');

    const finals = parseOsc777Markers(r.stdout).filter(m => m.kind === 'final');
    expect(finals.map(f => ({ turnId: f.payload.turnId, errorCode: f.payload.errorCode }))).toEqual([
      { turnId: 'turn-grace-1', errorCode: 'cancelled' },
      { turnId: 'turn-grace-2', errorCode: 'cancelled' },
      { turnId: 'turn-grace-post', errorCode: undefined },
    ]);
    expect(finals[2]!.payload.content).toContain('reply:fresh-post-stop');
  }, HEAVY_TEST_TIMEOUT_MS);

  it('enforces pipeline barriers for deferred /modelpin, /mode, /effort, /compact, and older qodercli without promptQueueing', async () => {
    // 1. Barriers on a promptQueueing-capable server: config (/modelpin), mode (/mode), effort (/effort), and /compact.
    const r = startRunner({ scenario: 'native' });
    await waitFor(() => parseOsc7501Events(r.stdout).some(e => e.state === 'idle'), 15_000, 'boot idle');

    // Barrier A: deferred /modelpin (config) + deferred /mode + deferred /effort while T1 runs
    r.sendFrame({ type: 'prompt', text: 'wait-release:b1', turnId: 'turn-b1', dispatchAttempt: 1 });
    await waitFor(() => readLog(r.log).some(e => e.type === 'head_start' && e.text === 'wait-release:b1'), 10_000, 'b1 active');

    r.sendFrame({ type: 'config', requestId: 'cfg-1', model: 'qoder-lite' });
    r.sendFrame({ type: 'mode', requestId: 'mode-1', mode: 'acceptEdits' });
    r.sendFrame({ type: 'effort', requestId: 'eff-1', effort: 'high' });
    r.sendFrame({ type: 'prompt', text: 'after-barriers', turnId: 'turn-b2', dispatchAttempt: 1 });

    await new Promise(resolveDelay => setTimeout(resolveDelay, 120));
    // T2 MUST NOT have been pipelined behind T1 while config/mode/effort barriers are pending!
    expect(readLog(r.log).filter(e => e.type === 'rpc' && e.method === 'session/prompt')).toHaveLength(1);

    r.release();
    await waitFor(
      () => parseOsc777Markers(r.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-b2'),
      15_000,
      'b2 settled',
    );
    const fb2 = parseOsc777Markers(r.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-b2')!;
    expect(fb2.payload.content).toContain('reply:after-barriers|mode=acceptEdits|model=qoder-lite|effort=high');

    // Barrier B: /compact must NEVER be pipelined behind a running prompt, nor pipeline a successor behind /compact.
    rmSync(r.releaseFile, { force: true });
    r.sendFrame({ type: 'prompt', text: 'wait-release:b3', turnId: 'turn-b3', dispatchAttempt: 1 });
    await waitFor(() => readLog(r.log).some(e => e.type === 'head_start' && e.text === 'wait-release:b3'), 10_000, 'b3 active');

    r.sendFrame({ type: 'compact', turnId: 'turn-compact', dispatchAttempt: 1 });
    r.sendFrame({ type: 'prompt', text: 'after-compact', turnId: 'turn-b4', dispatchAttempt: 1 });
    await new Promise(resolveDelay => setTimeout(resolveDelay, 100));

    // Only warmup-less b1, b2, b3 should have hit ACP so far (NOT /compact or b4).
    const promptTextsBeforeRelease = readLog(r.log)
      .filter(e => e.type === 'rpc' && e.method === 'session/prompt')
      .map(e => e.params.prompt[0].text);
    expect(promptTextsBeforeRelease).toEqual(['wait-release:b1', 'after-barriers', 'wait-release:b3']);

    r.release();
    await waitFor(
      () => parseOsc777Markers(r.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-b4'),
      15_000,
      'b4 settled',
    );
    const finals = parseOsc777Markers(r.stdout).filter(m => m.kind === 'final').map(m => m.payload.turnId);
    expect(finals).toEqual(['turn-b1', 'turn-b2', 'turn-b3', 'turn-compact', 'turn-b4']);

    // 2. Older qodercli without promptQueueing capability: holds T2 in local queue[] strictly sequentially.
    const rOld = startRunner({ scenario: 'no-queueing' });
    await waitFor(() => parseOsc7501Events(rOld.stdout).some(e => e.state === 'idle'), 15_000, 'old boot idle');

    rOld.sendFrame({ type: 'prompt', text: 'wait-release:old1', turnId: 'turn-old-1', dispatchAttempt: 1 });
    rOld.sendFrame({ type: 'prompt', text: 'old2', turnId: 'turn-old-2', dispatchAttempt: 1 });
    await waitFor(() => readLog(rOld.log).some(e => e.type === 'head_start' && e.text === 'wait-release:old1'), 10_000, 'old1 active');
    await new Promise(resolveDelay => setTimeout(resolveDelay, 100));

    expect(readLog(rOld.log).filter(e => e.type === 'rpc' && e.method === 'session/prompt')).toHaveLength(1);
    rOld.release();
    await waitFor(
      () => parseOsc777Markers(rOld.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-old-2'),
      15_000,
      'old2 settled',
    );
    expect(parseOsc777Markers(rOld.stdout).filter(m => m.kind === 'final').map(m => m.payload.turnId)).toEqual([
      'turn-old-1',
      'turn-old-2',
    ]);
  }, HEAVY_TEST_TIMEOUT_MS);

  it('dynamically falls back to sequential mode without failing T1 or T2 when a pipelined prompt hits a busy RPC error', async () => {
    const r = startRunner({ scenario: 'busy-fallback' });
    await waitFor(() => parseOsc7501Events(r.stdout).some(e => e.state === 'idle'), 15_000, 'boot idle');

    r.sendFrame({ type: 'prompt', text: 'wait-release:fb1', turnId: 'turn-fb-1', dispatchAttempt: 1 });
    r.sendFrame({ type: 'prompt', text: 'fb2', turnId: 'turn-fb-2', dispatchAttempt: 1 });
    r.sendFrame({ type: 'prompt', text: 'fb3', turnId: 'turn-fb-3', dispatchAttempt: 1 });

    // Fake ACP rejects pipelined fb2 with -32000 busy error while fb1 stays alive.
    await waitFor(() => readLog(r.log).some(e => e.type === 'busy_reject'), 10_000, 'busy_reject observed');

    // Release fb1 -> fb2 and fb3 must drain sequentially and BOTH succeed without failing!
    r.release();
    await waitFor(() => parseOsc7501Events(r.stdout).filter(e => e.state === 'idle').length >= 2, 15_000, 'fallback batch idle');

    const finals = parseOsc777Markers(r.stdout).filter(m => m.kind === 'final');
    expect(finals.map(f => ({ turnId: f.payload.turnId, errorCode: f.payload.errorCode }))).toEqual([
      { turnId: 'turn-fb-1', errorCode: undefined },
      { turnId: 'turn-fb-2', errorCode: undefined },
      { turnId: 'turn-fb-3', errorCode: undefined },
    ]);
    expect(finals[0]!.payload.content).toContain('reply:fb1');
    expect(finals[1]!.payload.content).toContain('reply:fb2');
    expect(finals[2]!.payload.content).toContain('reply:fb3');
    // Connection stayed warm (only 1 spawn)!
    expect(readLog(r.log).filter(e => e.type === 'spawn')).toHaveLength(1);
  }, HEAVY_TEST_TIMEOUT_MS);

  it('settles already-transmitted in-flight turns as execution_failed in FIFO order on transport crash while running never-sent queued turns on a fresh connection', async () => {
    const r = startRunner({ scenario: 'native' });
    await waitFor(() => parseOsc7501Events(r.stdout).some(e => e.state === 'idle'), 15_000, 'boot idle');

    // Warm up so crash-now + p2 are pipelined immediately on the same connection.
    r.sendFrame({ type: 'prompt', text: 'warmup', turnId: 'turn-cr-warm', dispatchAttempt: 1 });
    await waitFor(() => parseOsc7501Events(r.stdout).filter(e => e.state === 'idle').length >= 2, 15_000, 'warmup idle');

    // Pipeline T1 (crashes after 60ms) + T2 (pipelined to ACP), then add a compact turn T3
    // (which stays parked in local queue[] and is NEVER sent before crash).
    r.sendFrame({ type: 'prompt', text: 'crash-now', turnId: 'turn-cr-1', dispatchAttempt: 1 });
    r.sendFrame({ type: 'prompt', text: 'pipelined-victim', turnId: 'turn-cr-2', dispatchAttempt: 1 });
    r.sendFrame({ type: 'compact', turnId: 'turn-cr-3', dispatchAttempt: 1 });

    await waitFor(
      () => parseOsc777Markers(r.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-cr-3'),
      15_000,
      'T3 recovered on fresh connection',
    );
    await waitFor(() => parseOsc7501Events(r.stdout).filter(e => e.state === 'idle').length >= 3, 15_000, 'post-crash idle');

    const finals = parseOsc777Markers(r.stdout)
      .filter(m => m.kind === 'final' && m.payload.turnId !== 'turn-cr-warm');
    expect(finals.map(f => ({ turnId: f.payload.turnId, errorCode: f.payload.errorCode }))).toEqual([
      { turnId: 'turn-cr-1', errorCode: 'execution_failed' },
      { turnId: 'turn-cr-2', errorCode: 'execution_failed' },
      { turnId: 'turn-cr-3', errorCode: undefined },
    ]);
    expect(finals[0]!.index).toBeLessThan(finals[1]!.index);
    expect(finals[1]!.index).toBeLessThan(finals[2]!.index);
    // Fresh ACP child was spawned for T3.
    expect(readLog(r.log).filter(e => e.type === 'spawn')).toHaveLength(2);
  }, HEAVY_TEST_TIMEOUT_MS);
});

describe('worker synchronous runner_final_advance promotion, chunked finals, /stop alignment, and policy checks', () => {
  function createQoderWorkerHarness(initial: {
    activeTurnId: string;
    activeDispatchAttempt?: number;
    queued: Array<{ turnId: string; dispatchAttempt?: number; turnCallerOpenId?: string }>;
  }) {
    const sent: Array<Record<string, any>> = [];
    const observedCots: Array<{ entries: any[]; turn: { turnId?: string; dispatchAttempt?: number } }> = [];
    const terminals: Array<{ turnId: string; status: string; errorCode?: string; dispatchAttempt?: number }> = [];
    const idleRecoveryCalls: Array<{ op: 'arm' | 'clear'; turnId?: string }> = [];
    const retiredTurnIds = new Set<string>();
    const emittedTurnTerminals = new TurnTerminalDeduper();
    const activeTurnAuthority = new ActiveTurnAuthority();
    activeTurnAuthority.reserve({ turnId: initial.activeTurnId, dispatchAttempt: initial.activeDispatchAttempt });
    activeTurnAuthority.markStarted({ turnId: initial.activeTurnId, dispatchAttempt: initial.activeDispatchAttempt });

    const scope: Record<string, any> = {
      sessionId: 'sess-qoder-ta-1',
      lastInitConfig: { cliId: 'qodercli', cliSessionId: 'q-sid-1', larkAppId: 'app-1' },
      cliAdapter: { id: 'qodercli', runnerFramedInput: true, supportsTypeAhead: true },
      currentBotmuxTurnId: initial.activeTurnId as string | undefined,
      currentBotmuxDispatchAttempt: initial.activeDispatchAttempt as number | undefined,
      currentBotmuxCallerOpenId: undefined as string | undefined,
      currentBotmuxLinkRefMode: undefined,
      currentVcMeetingImTurnOrigin: undefined,
      currentTurnSteerPromoted: false,
      currentPromotedAbsorbedTurn: false,
      currentPromotedFromTurnId: undefined,
      currentPromotedFromDispatchAttempt: undefined,
      stopResidualCaptureIdentity: undefined,
      captureIdentityAnnounced: true,
      captureRevision: 1,
      workerSessionEventScope: undefined,
      queuedTypeAheadTurns: initial.queued.map(q => ({ ...q })),
      retiredTurnIds,
      emittedTurnTerminals,
      activeTurnAuthority,
      inflightInputs: new InflightInputTracker(),
      thinkingTurn: undefined,
      internalParkNativeReceipts: new Map(),
      normalizeDshCotMarker,
      normalizeAtomcodeCotMarker,
      normalizeQoderCotMarker,
      isCodexAppCliId,
      normalizeFinalUsage,
      resolveCodexAppFinalTurnIdentity,
      bridgePostText,
      runnerFinalOutcome,
      appRunnerSilenceDisposition,
      isNativeGatewayCoreProcess,
      cliName: () => 'Qoder CLI',
      log: vi.fn(),
      send: vi.fn((msg: Record<string, any>) => { sent.push(msg); }),
      observeCotEntries: vi.fn((entries: any[], turn: { turnId?: string; dispatchAttempt?: number }) => {
        observedCots.push({ entries, turn });
      }),
      flushThinkingUpdate: vi.fn(),
      rejectCodexAppControlMarker: vi.fn(),
      currentTurnHasFinalEvidence: () => false,
      syncQueuedTurnsFromMarkerDisk: () => false,
      turnTerminalEmitted: (turnId: string, dispatchAttempt?: number) =>
        emittedTurnTerminals.statusOf('sess-qoder-ta-1', turnId, dispatchAttempt) !== undefined,
      dropQueuedTurnRecord: (turnId: string, dispatchAttempt?: number) => {
        scope.queuedTypeAheadTurns = scope.queuedTypeAheadTurns.filter(
          (q: any) => !(q.turnId === turnId && q.dispatchAttempt === dispatchAttempt),
        );
      },
      markTurnRetired: (turnId?: string) => { if (turnId) retiredTurnIds.add(turnId); },
      rememberQueuedTurnAdvanceForPendingReady: vi.fn(),
      markActiveTurnStarted: vi.fn((next: { turnId?: string; dispatchAttempt?: number }) => {
        if (!next.turnId) return;
        activeTurnAuthority.reserve({ turnId: next.turnId, dispatchAttempt: next.dispatchAttempt });
        activeTurnAuthority.markStarted({ turnId: next.turnId, dispatchAttempt: next.dispatchAttempt });
      }),
      writeCliPidMarker: vi.fn(),
      publishSandboxRelayCapability: vi.fn(),
      cancelAntigravityFoldedReconcilePending: vi.fn(),
      clearAtomcodeRunnerIdleRecovery: vi.fn(() => { idleRecoveryCalls.push({ op: 'clear' }); }),
      armAtomcodeRunnerIdleRecovery: vi.fn((payload: Record<string, unknown>) => {
        idleRecoveryCalls.push({ op: 'arm', turnId: typeof payload.turnId === 'string' ? payload.turnId : undefined });
      }),
      emitTurnTerminal: vi.fn((turnId: string, status: string, errorCode?: string, dispatchAttempt?: number) => {
        emittedTurnTerminals.claim('sess-qoder-ta-1', turnId, dispatchAttempt, status as any);
        terminals.push({ turnId, status, errorCode, dispatchAttempt });
        activeTurnAuthority.releaseExact({ turnId, dispatchAttempt });
      }),
    };

    scope.decodeCodexAppPayload = (raw: string) => {
      try { return JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); } catch { return undefined; }
    };
    scope.setCaptureIdentity = loadWorkerFunction('setCaptureIdentity', scope);
    scope.advanceQueuedTypeAheadTurn = loadWorkerFunction('advanceQueuedTypeAheadTurn', scope);
    scope.handleTrustedCodexAppMarker = loadWorkerFunction('handleTrustedCodexAppMarker', scope);
    scope.minimaxFinalReceiver = new MinimaxFinalReceiver(
      payload => {
        void scope.handleTrustedCodexAppMarker('final', payload);
        const qoderHandoffDeferred = scope.queuedTypeAheadTurns.length > 0
          && payload.turnId === scope.currentBotmuxTurnId;
        if (!qoderHandoffDeferred
          && (typeof payload.turnId !== 'string' || payload.turnId === scope.currentBotmuxTurnId)) {
          scope.armAtomcodeRunnerIdleRecovery(payload);
        }
      },
      msg => scope.log(`Qoder CLI ${msg}`),
      () => 'Qoder CLI',
      {
        shouldDefer: owner => scope.queuedTypeAheadTurns.some(
          (queued: any) => queued.turnId === owner.turnId && queued.dispatchAttempt === owner.dispatchAttempt,
        ),
      },
    );
    const handleOsc = loadWorkerFunction<(body: string) => void>('handleAppRunnerOscMarker', scope);
    const decoder = new RunnerControlDecoder();

    const pushChunk = (raw: string) => {
      decoder.push(raw, true, body => handleOsc(body));
    };

    return { scope, sent, observedCots, terminals, idleRecoveryCalls, activeTurnAuthority, pushChunk };
  }

  function buildWire(fn: (writer: RunnerControlWriter) => void): string {
    let buf = '';
    const writer = new RunnerControlWriter(chunk => { buf += chunk; });
    fn(writer);
    return buf;
  }

  it('synchronously promotes T2 on same-chunk final(T1) + cot(T2) + final(T2) with zero dropped CoT or finals', () => {
    const h = createQoderWorkerHarness({
      activeTurnId: 'om_turn_1',
      activeDispatchAttempt: 1,
      queued: [{ turnId: 'om_turn_2', dispatchAttempt: 1, turnCallerOpenId: 'ou_user_1' }],
    });

    const t2Entries = [{ kind: 'thinking', text: 'Analyzing turn 2 immediately.' }];
    const singleChunk = buildWire(w => {
      writeMinimaxFinal(w, { content: 'Answer 1', turnId: 'om_turn_1', dispatchAttempt: 1 });
      w.marker('cot', { entries: t2Entries, turnId: 'om_turn_2', dispatchAttempt: 1 });
      writeMinimaxFinal(w, { content: 'Answer 2', turnId: 'om_turn_2', dispatchAttempt: 1 });
    });

    // Feed ALL THREE markers in ONE stdout chunk synchronously.
    h.pushChunk(singleChunk);

    // Both finals delivered in order!
    const finalOutputs = h.sent.filter(m => m.type === 'final_output');
    expect(finalOutputs.map(m => ({ turnId: m.turnId, content: m.content }))).toEqual([
      { turnId: 'om_turn_1', content: 'Answer 1' },
      { turnId: 'om_turn_2', content: 'Answer 2' },
    ]);

    // T2 CoT was NOT dropped!
    expect(h.observedCots).toEqual([
      { entries: t2Entries, turn: { turnId: 'om_turn_2', dispatchAttempt: 1 } },
    ]);

    // capture_identity(T2) was emitted so daemon repaints T2's card from queued -> working!
    const captureEvents = h.sent.filter(m => m.type === 'capture_identity');
    expect(captureEvents).toHaveLength(1);
    expect(captureEvents[0]).toMatchObject({ turnId: 'om_turn_2', dispatchAttempt: 1 });

    // Both turn terminals emitted in strict FIFO order and queuedTypeAheadTurns is drained!
    expect(h.terminals).toEqual([
      { turnId: 'om_turn_1', status: 'completed', errorCode: undefined, dispatchAttempt: 1 },
      { turnId: 'om_turn_2', status: 'completed', errorCode: undefined, dispatchAttempt: 1 },
    ]);
    expect(h.scope.queuedTypeAheadTurns).toEqual([]);

    // Stale idle recovery was cleared on T1 -> T2 promotion and ONLY armed after T2's final!
    expect(h.idleRecoveryCalls).toEqual([
      { op: 'clear' },
      { op: 'arm', turnId: 'om_turn_2' },
    ]);
  });

  it('does NOT reset chunked final-start/final-chunk/final-end for T1 mid-stream and promotes T2 only after final-end completes', () => {
    const h = createQoderWorkerHarness({
      activeTurnId: 'om_chunk_1',
      activeDispatchAttempt: 1,
      queued: [{ turnId: 'om_chunk_2', dispatchAttempt: 1 }],
    });

    const chunk1 = Buffer.from('A'.repeat(16_384), 'utf8');
    const chunk2 = Buffer.from('B'.repeat(1_024) + '-END-OF-T1', 'utf8');
    const largeAnswer = Buffer.concat([chunk1, chunk2]).toString('utf8');
    const wire = buildWire(w => {
      w.marker('final-start', { id: 'chunked-final-1', total: 2, turnId: 'om_chunk_1', dispatchAttempt: 1 });
      w.marker('final-chunk', { id: 'chunked-final-1', index: 0, data: chunk1.toString('base64') });
      w.marker('final-chunk', { id: 'chunked-final-1', index: 1, data: chunk2.toString('base64') });
      w.marker('final-end', { id: 'chunked-final-1', total: 2, turnId: 'om_chunk_1', dispatchAttempt: 1 });
      w.marker('cot', { entries: [{ kind: 'thinking', text: 'T2 thought' }], turnId: 'om_chunk_2', dispatchAttempt: 1 });
      writeMinimaxFinal(w, { content: 'Short T2 answer', turnId: 'om_chunk_2', dispatchAttempt: 1 });
    });
    expect(wire).toContain('final-start:');
    expect(wire).toContain('final-chunk:');
    expect(wire).toContain('final-end:');

    // Split mid-stream right after final-start to verify T2 has NOT promoted yet.
    const splitAt = wire.indexOf('final-chunk:');
    h.pushChunk(wire.slice(0, splitAt));
    expect(h.scope.currentBotmuxTurnId).toBe('om_chunk_1');
    expect(h.scope.queuedTypeAheadTurns).toHaveLength(1);
    expect(h.terminals).toHaveLength(0);

    // Feed the rest of the chunked stream + T2 CoT + T2 final.
    h.pushChunk(wire.slice(splitAt));

    const finalOutputs = h.sent.filter(m => m.type === 'final_output');
    expect(finalOutputs).toHaveLength(2);
    expect(finalOutputs[0]!.turnId).toBe('om_chunk_1');
    expect(finalOutputs[0]!.content).toBe(largeAnswer);
    expect(finalOutputs[1]!.turnId).toBe('om_chunk_2');
    expect(finalOutputs[1]!.content).toBe('Short T2 answer');
    expect(h.observedCots).toHaveLength(1);
    expect(h.observedCots[0]!.turn.turnId).toBe('om_chunk_2');
    expect(h.terminals.map(t => t.turnId)).toEqual(['om_chunk_1', 'om_chunk_2']);
    expect(h.scope.queuedTypeAheadTurns).toEqual([]);
  });

  it('drains cancelled T1 + cancelled T2 synchronously on /stop without leaving stuck cards or leaked queuedTypeAheadTurns', () => {
    const h = createQoderWorkerHarness({
      activeTurnId: 'om_cancel_1',
      activeDispatchAttempt: 1,
      queued: [{ turnId: 'om_cancel_2', dispatchAttempt: 1 }],
    });

    const stopWire = buildWire(w => {
      writeMinimaxFinal(w, { content: 'Qoder CLI 本轮执行已中断。', errorCode: 'cancelled', turnId: 'om_cancel_1', dispatchAttempt: 1 });
      writeMinimaxFinal(w, { content: 'Qoder CLI 本轮执行已中断。', errorCode: 'cancelled', turnId: 'om_cancel_2', dispatchAttempt: 1 });
    });

    h.pushChunk(stopWire);

    expect(h.terminals).toEqual([
      { turnId: 'om_cancel_1', status: 'cancelled', errorCode: 'cancelled', dispatchAttempt: 1 },
      { turnId: 'om_cancel_2', status: 'cancelled', errorCode: 'cancelled', dispatchAttempt: 1 },
    ]);
    expect(h.scope.queuedTypeAheadTurns).toEqual([]);
    expect(h.sent.filter(m => m.type === 'capture_identity')).toHaveLength(1);
  });

  it('buffers a queued T2 final when evidence-driven promotion fails closed, then replays it after real advancement', async () => {
    const h = createQoderWorkerHarness({
      activeTurnId: 'om_evidence_1',
      activeDispatchAttempt: 1,
      queued: [{ turnId: 'om_evidence_2', dispatchAttempt: 1 }],
    });
    h.scope.currentTurnHasFinalEvidence = () => true;
    h.scope.cliPidMarker = undefined;
    h.scope.basename = basename;

    h.pushChunk(buildWire(w => {
      writeMinimaxFinal(w, { content: 'Answer 1', turnId: 'om_evidence_1', dispatchAttempt: 1 });
      writeMinimaxFinal(w, { content: 'Answer 2', turnId: 'om_evidence_2', dispatchAttempt: 1 });
    }));

    expect(h.scope.currentBotmuxTurnId).toBe('om_evidence_1');
    expect(h.sent.filter(m => m.type === 'final_output').map(m => m.turnId)).toEqual(['om_evidence_1']);
    expect(h.scope.queuedTypeAheadTurns.map((q: any) => q.turnId)).toEqual(['om_evidence_2']);
    // A fail-closed handoff is not a clean final suitable for idle recovery.
    expect(h.idleRecoveryCalls).toEqual([]);

    h.scope.currentTurnHasFinalEvidence = () => false;
    expect(h.scope.advanceQueuedTypeAheadTurn('evidence_recovered')).toBe(true);
    await new Promise(resolveDelay => setTimeout(resolveDelay, 0));

    expect(h.scope.currentBotmuxTurnId).toBe('om_evidence_2');
    expect(h.sent.filter(m => m.type === 'final_output').map(m => ({ turnId: m.turnId, content: m.content }))).toEqual([
      { turnId: 'om_evidence_1', content: 'Answer 1' },
      { turnId: 'om_evidence_2', content: 'Answer 2' },
    ]);
    expect(h.terminals.map(t => t.turnId)).toEqual(['om_evidence_1', 'om_evidence_2']);
    expect(h.scope.queuedTypeAheadTurns).toEqual([]);
  });

  it('retains every chunk of a deferred large final and replays it intact after promotion', async () => {
    const h = createQoderWorkerHarness({
      activeTurnId: 'om_evidence_chunk_1',
      activeDispatchAttempt: 1,
      queued: [{ turnId: 'om_evidence_chunk_2', dispatchAttempt: 1 }],
    });
    h.scope.currentTurnHasFinalEvidence = () => true;
    h.scope.cliPidMarker = undefined;
    h.scope.basename = basename;
    const largeAnswer = 'A'.repeat(16_384) + 'B'.repeat(4_096);

    h.pushChunk(buildWire(w => {
      writeMinimaxFinal(w, { content: 'Answer 1', turnId: 'om_evidence_chunk_1', dispatchAttempt: 1 });
      writeMinimaxFinal(w, { content: largeAnswer, turnId: 'om_evidence_chunk_2', dispatchAttempt: 1 });
    }));
    expect(h.sent.filter(m => m.type === 'final_output')).toHaveLength(1);

    h.scope.currentTurnHasFinalEvidence = () => false;
    h.scope.advanceQueuedTypeAheadTurn('evidence_recovered');
    await new Promise(resolveDelay => setTimeout(resolveDelay, 0));

    const finals = h.sent.filter(m => m.type === 'final_output');
    expect(finals).toHaveLength(2);
    expect(finals[1]).toMatchObject({ turnId: 'om_evidence_chunk_2', content: largeAnswer });
    expect(h.terminals.map(t => t.turnId)).toEqual(['om_evidence_chunk_1', 'om_evidence_chunk_2']);
  });

  it('replays consecutive deferred turns in FIFO after promotion resumes', async () => {
    const h = createQoderWorkerHarness({
      activeTurnId: 'om_multi_1',
      activeDispatchAttempt: 1,
      queued: [
        { turnId: 'om_multi_2', dispatchAttempt: 1 },
        { turnId: 'om_multi_3', dispatchAttempt: 1 },
      ],
    });
    h.scope.currentTurnHasFinalEvidence = () => true;
    h.scope.cliPidMarker = undefined;
    h.scope.basename = basename;
    h.pushChunk(buildWire(w => {
      for (const index of [1, 2, 3]) {
        writeMinimaxFinal(w, { content: `Answer ${index}`, turnId: `om_multi_${index}`, dispatchAttempt: 1 });
      }
    }));
    expect(h.sent.filter(m => m.type === 'final_output').map(m => m.turnId)).toEqual(['om_multi_1']);

    h.scope.currentTurnHasFinalEvidence = () => false;
    h.scope.advanceQueuedTypeAheadTurn('evidence_recovered');
    await new Promise(resolveDelay => setTimeout(resolveDelay, 0));

    expect(h.sent.filter(m => m.type === 'final_output').map(m => m.turnId)).toEqual(['om_multi_1', 'om_multi_2', 'om_multi_3']);
    expect(h.terminals.map(t => t.turnId)).toEqual(['om_multi_1', 'om_multi_2', 'om_multi_3']);
    expect(h.scope.queuedTypeAheadTurns).toEqual([]);
  });

  it('clears a retired skipped-prefix owner so its deferred frames cannot block the current turn', async () => {
    const h = createQoderWorkerHarness({
      activeTurnId: 'om_skip_1',
      activeDispatchAttempt: 1,
      queued: [
        { turnId: 'om_skip_2', dispatchAttempt: 1 },
        { turnId: 'om_skip_3', dispatchAttempt: 1 },
      ],
    });
    h.scope.currentTurnHasFinalEvidence = () => true;
    h.scope.cliPidMarker = undefined;
    h.scope.basename = basename;
    h.pushChunk(buildWire(w => {
      for (const index of [1, 2, 3]) {
        writeMinimaxFinal(w, { content: `Answer ${index}`, turnId: `om_skip_${index}`, dispatchAttempt: 1 });
      }
    }));
    expect(h.sent.filter(m => m.type === 'final_output').map(m => m.turnId)).toEqual(['om_skip_1']);

    // Mirror the PID-marker active-advance path: retire the skipped prefix and
    // splice it out before installing the attested current identity.
    loadWorkerFunction('retireSkippedQueuedPrefix', h.scope)(1);
    h.scope.queuedTypeAheadTurns.splice(0, 1);
    h.scope.activeTurnAuthority.reserve({ turnId: 'om_skip_3', dispatchAttempt: 1 });
    h.scope.activeTurnAuthority.markStarted({ turnId: 'om_skip_3', dispatchAttempt: 1 });
    h.scope.setCaptureIdentity('om_skip_3', 1);
    await new Promise(resolveDelay => setTimeout(resolveDelay, 0));

    expect(h.sent.filter(m => m.type === 'final_output').map(m => m.turnId)).toEqual(['om_skip_1', 'om_skip_3']);
    expect(h.terminals.map(t => t.turnId)).toEqual(['om_skip_1', 'om_skip_3']);
  });

  it('verifies qodercli supportsTypeAhead=true, safe disableCliBypass policy, queued wait-dispatch, and serial queueAfterActiveTurn/scheduled turns', () => {
    const adapter = createQodercliAdapter('/bin/true');
    expect(adapter.supportsTypeAhead).toBe(true);
    expect(adapter.runnerFramedInput).toBe(true);

    // disableCliBypass only blocks antigravity, never qodercli.
    expect(resolvePtyInputPolicy(adapter, true, false, { disableCliBypass: true })).toEqual({
      supportsTypeAhead: true,
      allowBackToBackWrites: true,
    });

    // wait-dispatch classifies qodercli adapter-write as 'queued' (not 'steer').
    expect(cliWaitDeliveryKind('qodercli', { channel: 'adapter-write' })).toBe('queued');
    expect(classifyPreviousTurnDispatch({
      targetTurnId: 'om_t2',
      queuedTurnIds: ['om_t2'],
      delivery: { channel: 'adapter-write' },
      cliId: 'qodercli',
    })).toBe('queued');

    // Ordinary interactive follow-up allows type-ahead.
    expect(pendingInputAllowsTypeAhead(true, false, { content: 'follow-up', turnId: 'om_t2' })).toBe(true);
    // queueAfterActiveTurn and scheduled turns remain strictly serial behind T1.
    expect(pendingInputAllowsTypeAhead(true, false, {
      content: 'serial follow-up',
      turnId: 'om_serial',
      queueAfterActiveTurn: true,
    })).toBe(false);
    expect(pendingInputAllowsTypeAhead(true, false, {
      content: 'scheduled run',
      turnId: 'schedule:task-1:11111111-1111-4111-8111-111111111111',
      queueAfterActiveTurn: true,
      scheduledRun: {
        taskId: 'task-1',
        taskName: 'nightly',
        scheduleExpr: '0 0 * * *',
        scheduledAt: '2026-12-13T00:00:00Z',
        firedAt: '2026-12-13T00:00:01Z',
      },
    })).toBe(false);
    expect(pendingInputAllowsTypeAhead(true, false, {
      content: 'task continuation',
      turnId: 'om_cont',
      trustedCaller: {
        senderType: 'user',
        taskContinuation: true,
      },
    })).toBe(false);
  });
});

describe('real qodercli --acp runner E2E (isolated temp QODER_CONFIG_DIR)', () => {
  const realIt = canRunRealQoderE2E() ? it : it.skip;

  realIt('pipelines T1 + T2 in FIFO order, cancels pipelined T3 + T4 via Ctrl-C cleanly, and completes post-stop T5', async () => {
    const sourceAuthDir = resolveRealQoderAuthDir();
    expect(sourceAuthDir).toBeTruthy();

    const isolatedRoot = makeTempDir('botmux-real-qoder-runner-e2e-');
    const isolatedConfigDir = join(isolatedRoot, 'qoder-config');
    const isolatedWorkDir = join(isolatedRoot, 'workspace');
    mkdirSync(isolatedConfigDir, { recursive: true });
    mkdirSync(isolatedWorkDir, { recursive: true });
    // Read-only copy of .auth only; never mutates ~/.qoder.
    cpSync(sourceAuthDir!, join(isolatedConfigDir, '.auth'), { recursive: true });
    writeFileSync(join(isolatedWorkDir, 'README.txt'), 'isolated qoder runner e2e\n', 'utf8');

    const r = startRunner({
      executable: 'qodercli',
      configDir: isolatedConfigDir,
      cwd: isolatedWorkDir,
      extraArgs: ['--model', 'efficient', '--permission-mode', 'dontAsk', '--idle-timeout-ms', '60000'],
    });
    await waitFor(() => parseOsc7501Events(r.stdout).some(e => e.state === 'idle'), 30_000, 'real runner boot idle');

    // 1. Send T1 + T2 back-to-back and verify strict FIFO finals + single trailing idle.
    r.sendFrame({
      type: 'prompt',
      text: 'Reply with only the single word ALPHA and nothing else.',
      turnId: 'real-t1',
      dispatchAttempt: 1,
    });
    r.sendFrame({
      type: 'prompt',
      text: 'Reply with only the single word BETA and nothing else.',
      turnId: 'real-t2',
      dispatchAttempt: 1,
    });

    await waitFor(
      () => parseOsc7501Events(r.stdout).filter(e => e.state === 'idle').length >= 2,
      60_000,
      'real T1+T2 batch idle',
    );

    const batch1Finals = parseOsc777Markers(r.stdout).filter(m => m.kind === 'final');
    expect(batch1Finals.map(f => f.payload.turnId)).toEqual(['real-t1', 'real-t2']);
    expect(batch1Finals[0]!.index).toBeLessThan(batch1Finals[1]!.index);
    expect(batch1Finals[0]!.payload.errorCode).toBeUndefined();
    expect(batch1Finals[1]!.payload.errorCode).toBeUndefined();
    expect(String(batch1Finals[0]!.payload.content).trim().length).toBeGreaterThan(0);
    expect(String(batch1Finals[1]!.payload.content).trim().length).toBeGreaterThan(0);

    // 2. Send long-running T3 + T4 back-to-back, then Ctrl-C (\x03) to cancel both in strict FIFO order.
    const prevIdleCount = parseOsc7501Events(r.stdout).filter(e => e.state === 'idle').length;
    r.sendFrame({
      type: 'prompt',
      text: 'Write a detailed 500-word essay explaining the history of Unix pipes and streams.',
      turnId: 'real-t3',
      dispatchAttempt: 1,
    });
    r.sendFrame({
      type: 'prompt',
      text: 'Write a detailed 500-word essay explaining the history of JSON-RPC.',
      turnId: 'real-t4',
      dispatchAttempt: 1,
    });

    await new Promise(resolveDelay => setTimeout(resolveDelay, 600));
    r.child.stdin.write('\x03');

    await waitFor(
      () => parseOsc7501Events(r.stdout).filter(e => e.state === 'idle').length > prevIdleCount,
      30_000,
      'real stop idle',
    );

    const stopFinals = parseOsc777Markers(r.stdout)
      .filter(m => m.kind === 'final' && (m.payload.turnId === 'real-t3' || m.payload.turnId === 'real-t4'));
    expect(stopFinals.map(f => f.payload.turnId)).toEqual(['real-t3', 'real-t4']);
    expect(stopFinals[0]!.index).toBeLessThan(stopFinals[1]!.index);
    expect(stopFinals[0]!.payload.errorCode).toBe('cancelled');
    expect(stopFinals[1]!.payload.errorCode).toBe('cancelled');

    // 3. Post-stop T5 succeeds cleanly on the same runner!
    const prevIdleCount2 = parseOsc7501Events(r.stdout).filter(e => e.state === 'idle').length;
    r.sendFrame({
      type: 'prompt',
      text: 'Reply with only the single word GAMMA and nothing else.',
      turnId: 'real-t5',
      dispatchAttempt: 1,
    });

    await waitFor(
      () => parseOsc7501Events(r.stdout).filter(e => e.state === 'idle').length > prevIdleCount2,
      45_000,
      'real post-stop T5 idle',
    );

    const f5 = parseOsc777Markers(r.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'real-t5');
    expect(f5).toBeDefined();
    expect(f5!.payload.errorCode).toBeUndefined();
    expect(String(f5!.payload.content).trim().length).toBeGreaterThan(0);
  }, 120_000);
});
