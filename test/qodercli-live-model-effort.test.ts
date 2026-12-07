import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLI_MODEL_CHOICES } from '../src/adapters/cli/model-choices.js';
import { createQodercliAdapter } from '../src/adapters/cli/qodercli.js';
import { config } from '../src/config.js';
import * as registry from '../src/bot-registry.js';
import * as dispatcher from '../src/im/lark/event-dispatcher.js';
import * as store from '../src/services/session-store.js';
import {
  QODER_MODEL_CHOICES,
  QODER_REASONING_EFFORTS,
  isQoderReasoningEffort,
  parseQoderListModelsOutput,
  resolveQoderModelId,
} from '../src/services/qoder-models.js';
import {
  QODERCLI_REASONING_EFFORTS,
  cliModelSupportsReasoningEffort,
  isCodexReasoningEffort,
  qodercliReasoningEffortsForModel,
  reasoningEffortsForCliModel,
} from '../src/services/codex-reasoning-effort.js';
import {
  buildModelChoicesResponse,
  createModelCatalog,
  staticModelChoices,
} from '../src/services/model-catalog.js';
import { validateModelPin } from '../src/core/model-pin.js';
import {
  __testOnly_resetRestartCoordinator,
  isSessionEffortChangeInFlight,
  rollbackSessionModelPin,
  updateQoderConfig,
  updateQoderEffort,
} from '../src/core/worker-pool.js';
import { handleCommand } from '../src/core/command-handler.js';
import { classifySlash } from '../src/core/command-router.js';
import { sessionKey } from '../src/core/types.js';
import { ProgramStatusFramingStream, type ProgramStatusEvent } from '../src/utils/program-status-parser.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';
import { QoderAcpSession } from '../src/services/qoder-acp.js';
import { applyWorkerLaunchModel } from '../src/core/worker-launch-model.js';
import { isNativeReasoningEffort, isNativeReasoningEffortForCli } from '../src/services/native-reasoning-observation.js';

const FAKE_QODER_LIVE_ACP = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.QODER_LIVE_TEST_LOG;
const log = (entry) => {
  if (!logFile) return;
  appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + '\\n');
};
const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
};

log({ type: 'spawn', pid: process.pid, args: process.argv.slice(2) });

const MODELS = {
  auto: { name: 'Auto', efforts: [], defaultEffort: undefined },
  ultimate: {
    name: 'Ultimate',
    efforts: [
      { value: 'none', name: 'None' },
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra High' },
      { value: 'max', name: 'Max' },
    ],
    defaultEffort: 'xhigh',
  },
  fast: { name: 'Fast', efforts: [], defaultEffort: undefined },
  efficient: { name: 'Efficient', efforts: [], defaultEffort: undefined },
  gmodel_latest: {
    name: 'GLM-5.4',
    efforts: [
      { value: 'none', name: 'None' },
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
      { value: 'max', name: 'Max' },
    ],
    defaultEffort: 'high',
  },
  'byok/custom-fast': {
    name: 'Custom Fast BYOK',
    efforts: [],
    defaultEffort: undefined,
  },
  'byok/custom-reasoner': {
    name: 'Custom Reasoner BYOK',
    efforts: [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
    ],
    defaultEffort: 'high',
  },
  'byok/rpc-reject-effort': {
    name: 'RPC Reject Effort BYOK',
    efforts: [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
    ],
    defaultEffort: 'high',
    rpcRejectValues: ['high'],
  },
};

const MODES = [
  { id: 'default', name: 'Default' },
  { id: 'yolo', name: 'Bypass Permissions' },
];

let sessionId = 'qoder-live-sess-1';
let mode = 'default';
let model = 'ultimate';
let effort = 'xhigh';
let promptInFlight = false;

function buildConfigOptions() {
  const spec = MODELS[model] ?? { name: model, efforts: [], defaultEffort: undefined };
  const opts = [
    {
      id: 'mode',
      category: 'mode',
      type: 'select',
      currentValue: mode,
      options: MODES.map(m => ({ value: m.id, name: m.name })),
    },
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: Object.entries(MODELS).map(([id, info]) => ({ value: id, name: info.name })),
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
      availableModels: Object.entries(MODELS).map(([id, info]) => ({ modelId: id, name: info.name })),
    },
    configOptions: buildConfigOptions(),
  };
}

function emitConfigUpdate() {
  send({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: buildConfigOptions(),
      },
    },
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ type: 'rpc', msg });
  const { id, method, params } = msg;

  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'qoder-cli', version: '1.1.103' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, fork: {}, list: {}, delete: {} },
        },
      },
    });
    return;
  }
  if (method === 'session/new') {
    send({ id, result: envelope() });
    return;
  }
  if (method === 'session/resume') {
    sessionId = params.sessionId;
    send({ id, result: envelope() });
    return;
  }
  if (method === 'session/set_mode') {
    mode = params.modeId;
    emitConfigUpdate();
    send({ id, result: {} });
    return;
  }
  if (method === 'session/set_model') {
    if (promptInFlight) log({ type: 'rpc_while_prompt_in_flight', method });
    if (!Object.prototype.hasOwnProperty.call(MODELS, params.modelId)) {
      send({ id, error: { code: -32602, message: 'Unknown model: ' + params.modelId } });
      return;
    }
    model = params.modelId;
    effort = MODELS[model].defaultEffort;
    // Match real qodercli 1.1.103 wire order: config_option_update notification BEFORE result {}.
    emitConfigUpdate();
    send({ id, result: {} });
    return;
  }
  if (method === 'session/set_config_option') {
    if (promptInFlight) log({ type: 'rpc_while_prompt_in_flight', method });
    if (params.configId === 'reasoning_effort') {
      const spec = MODELS[model];
      const allowed = spec ? spec.efforts.map(e => e.value) : [];
      if (!allowed.includes(params.value) || spec?.rpcRejectValues?.includes(params.value)) {
        send({ id, error: { code: -32602, message: 'Unsupported reasoning_effort: ' + params.value } });
        return;
      }
      effort = params.value;
    }
    emitConfigUpdate();
    send({ id, result: { configOptions: buildConfigOptions() } });
    return;
  }
  if (method === 'session/close') {
    send({ id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    const blocks = params.prompt || [];
    const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\\n');
    const finishPrompt = () => {
      promptInFlight = false;
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'reply:' + text + '|model=' + model + '|effort=' + (effort ?? 'null') },
          },
        },
      });
      send({ id, result: { stopReason: 'end_turn' } });
    };
    promptInFlight = true;
    if (text === 'slow-turn') {
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'working...' },
          },
        },
      });
      setTimeout(finishPrompt, 250);
    } else {
      finishPrompt();
    }
  }
});
`;

const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

function makeTempDir(prefix = 'botmux-qoder-live-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function createFakeQoderFixture() {
  const root = makeTempDir();
  const scriptPath = join(root, 'fake-qoder-live-acp.mjs');
  writeFileSync(scriptPath, FAKE_QODER_LIVE_ACP);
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

async function waitFor(check: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for qoder-runner event');
    await new Promise(r => setTimeout(r, 20));
  }
}

function startRunner(extra: string[] = [], existingFixture?: ReturnType<typeof createFakeQoderFixture>) {
  const f = existingFixture ?? createFakeQoderFixture();
  const child = spawnTsScript(
    resolve('src/qoder-runner.ts'),
    [
      '--qoder-bin', f.executable,
      '--cwd', f.root,
      '--config-dir', join(f.root, 'qoder-cfg'),
      ...extra,
    ],
    { env: { ...process.env, QODER_LIVE_TEST_LOG: f.log } },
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

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise<void>(r => child.once('close', () => r()));
      child.kill('SIGTERM');
      await closed;
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Qoder model catalog & alias resolution wiring', () => {
  it('wires CLI_MODEL_CHOICES, staticModelChoices, and adapter modelChoices to all 18 verified Qoder models', () => {
    expect(CLI_MODEL_CHOICES.qodercli).toEqual([...QODER_MODEL_CHOICES]);
    expect(staticModelChoices('qodercli')).toEqual([...QODER_MODEL_CHOICES]);
    const adapter = createQodercliAdapter('/bin/true');
    expect(adapter.modelChoices).toEqual([...QODER_MODEL_CHOICES]);
  });

  it('resolves display-name aliases and passes through custom BYOK model IDs untouched', () => {
    expect(resolveQoderModelId('GLM-5.4')).toBe('gmodel_latest');
    expect(resolveQoderModelId('Fast')).toBe('fast');
    expect(resolveQoderModelId('Ultimate')).toBe('ultimate');
    expect(resolveQoderModelId('openai/gpt-5')).toBe('openai/gpt-5');
    expect(resolveQoderModelId('byok/custom-reasoner')).toBe('byok/custom-reasoner');
  });

  it('ignores unauthenticated CLI prose in parseQoderListModelsOutput', () => {
    expect(parseQoderListModelsOutput('Not logged in. Run `qodercli login` to authenticate.\n')).toEqual([]);
  });

  it('enforces per-model Qoder reasoning effort capabilities in codex-reasoning-effort and validateModelPin', () => {
    expect(qodercliReasoningEffortsForModel('fast')).toEqual([]);
    expect(qodercliReasoningEffortsForModel('Fast')).toEqual([]);
    expect(qodercliReasoningEffortsForModel('auto')).toEqual([]);
    expect(qodercliReasoningEffortsForModel('efficient')).toEqual([]);
    expect(qodercliReasoningEffortsForModel('gmodel_latest')).toEqual(['low', 'high', 'max']);
    expect(qodercliReasoningEffortsForModel('GLM-5.4')).toEqual(['low', 'high', 'max']);
    expect(qodercliReasoningEffortsForModel('ultimate')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(reasoningEffortsForCliModel('qodercli', 'byok/custom-model')).toEqual(QODERCLI_REASONING_EFFORTS);
    expect(cliModelSupportsReasoningEffort('qodercli', 'fast', 'high')).toBe(false);
    expect(cliModelSupportsReasoningEffort('qodercli', 'gmodel_latest', 'medium')).toBe(false);
    expect(cliModelSupportsReasoningEffort('qodercli', 'gmodel_latest', 'high')).toBe(true);
    expect(cliModelSupportsReasoningEffort('qodercli', 'ultimate', 'ultra')).toBe(false);

    expect(validateModelPin({ model: 'gmodel_latest', effort: 'high' }, { cliId: 'qodercli' })).toBeUndefined();
    expect(validateModelPin({ model: 'fast' }, { cliId: 'qodercli' })).toBeUndefined();
    expect(validateModelPin({ model: 'fast', effort: 'high' }, { cliId: 'qodercli' })).toMatch(/不支持推理强度/);
    expect(validateModelPin({ model: 'gmodel_latest', effort: 'medium' }, { cliId: 'qodercli' })).toMatch(/不支持推理强度/);
  });

  it('exposes detectModelCapabilities with settings.json BYOK models, live --list-models enrichment, and model-catalog reasoningEffortsByModel', async () => {
    const dir = makeTempDir();
    const cfgDir = join(dir, 'qoder-cfg');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, 'settings.json'), JSON.stringify({
      model: { name: 'byok/default-model' },
      providers: [{ name: 'custom', models: [{ modelId: 'byok/o3', name: 'OpenAI o3' }] }],
    }));

    // 1) Fallback to static + settings.json when binary prints unauthenticated message
    const unauthBin = join(dir, 'qoder-unauth');
    writeFileSync(unauthBin, "#!/bin/sh\necho 'Not logged in. Run `qodercli login` to authenticate.'\n", { mode: 0o755 });
    const adapterUnauth = createQodercliAdapter(unauthBin);
    const capsUnauth = await adapterUnauth.detectModelCapabilities!({ env: { QODER_CONFIG_DIR: cfgDir } });
    expect(capsUnauth).not.toBeNull();
    expect(capsUnauth!.map(c => c.slug)).toContain('ultimate');
    expect(capsUnauth!.map(c => c.slug)).toContain('gmodel_latest');
    expect(capsUnauth!.map(c => c.slug)).toContain('byok/o3');
    expect(capsUnauth!.map(c => c.slug)).toContain('byok/default-model');
    expect(capsUnauth!.find(c => c.slug === 'gmodel_latest')?.reasoningEfforts).toEqual(['none', 'low', 'high', 'max']);
    expect(capsUnauth!.find(c => c.slug === 'fast')?.reasoningEfforts).toBeUndefined();

    // 2) Live --list-models enrichment merged with settings.json
    const liveBin = join(dir, 'qoder-live-list');
    writeFileSync(liveBin, '#!/bin/sh\nprintf "MODEL\\nUltimate\\nFast\\nGLM-5.4\\nbyok/live-model\\n"\n', { mode: 0o755 });
    const adapterLive = createQodercliAdapter(liveBin);
    const catalog = createModelCatalog();
    const detected = await catalog.detectModelCatalog('qodercli', {
      adapterFactory: () => adapterLive,
      probeEnv: { QODER_CONFIG_DIR: cfgDir },
    });
    expect(detected?.models).toEqual(['ultimate', 'fast', 'gmodel_latest', 'byok/live-model', 'byok/o3', 'byok/default-model']);

    const response = await buildModelChoicesResponse('qodercli', {
      adapterFactory: () => adapterLive,
      probeEnv: { QODER_CONFIG_DIR: cfgDir },
      runtimeContext: `qoder-live-test-${Date.now()}`,
    });
    expect(response.source).toBe('live');
    expect(response.reasoningEffortsByModel).toEqual({
      ultimate: ['low', 'medium', 'high', 'xhigh', 'max'],
      gmodel_latest: ['low', 'high', 'max'],
    });

    // 3) Missing / nonexistent qodercli binary fails soft fast without throwing or blocking
    const missingAdapter = createQodercliAdapter('/nonexistent/path/to/qodercli');
    const startedAt = Date.now();
    const missingCaps = await missingAdapter.detectModelCapabilities!({ env: { QODER_CONFIG_DIR: join(dir, 'absent-cfg') } });
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(missingCaps).not.toBeNull();
    expect(missingCaps!.map(c => c.slug)).toEqual([...QODER_MODEL_CHOICES]);

    // 4) Alias lookup against a narrowed live catalog works for display names too
    expect(qodercliReasoningEffortsForModel('GLM-5.4', [
      { slug: 'gmodel_latest', reasoningEfforts: ['max', 'low', 'ultra'] },
    ])).toEqual(['low', 'max']);
  });
});

describe('qoder-runner live effort & config framed commands', () => {
  it('handles pre-open future_only and invalid effort/config frames without eagerly spawning ACP', async () => {
    const r = startRunner();
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));

    // Invalid global effort before ACP opens
    r.sendFrame({ type: 'effort', requestId: 'pre-bad-effort', effort: 'ultra' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'pre-bad-effort'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'pre-bad-effort')?.payload).toEqual({
      requestId: 'pre-bad-effort',
      status: 'invalid',
      choices: [...QODER_REASONING_EFFORTS],
    });

    // Invalid model+effort pair before ACP opens (fast rejects effort)
    r.sendFrame({ type: 'config', requestId: 'pre-fast-effort', model: 'Fast', effort: 'high' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'pre-fast-effort'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'config_result' && m.payload.requestId === 'pre-fast-effort')?.payload).toMatchObject({
      requestId: 'pre-fast-effort',
      status: 'invalid',
      choices: [],
    });

    // Valid pre-open config + effort -> future_only, still zero ACP spawns!
    r.sendFrame({ type: 'config', requestId: 'pre-cfg-ok', model: 'Ultimate', effort: 'high' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'pre-cfg-ok'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'config_result' && m.payload.requestId === 'pre-cfg-ok')?.payload).toEqual({
      requestId: 'pre-cfg-ok',
      status: 'future_only',
      model: 'ultimate',
      reasoningEffort: 'high',
    });

    r.sendFrame({ type: 'effort', requestId: 'pre-eff-ok', effort: 'low' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'pre-eff-ok'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'pre-eff-ok')?.payload).toEqual({
      requestId: 'pre-eff-ok',
      status: 'future_only',
    });
    expect(readLog(r.h.log).filter(e => e.type === 'spawn')).toHaveLength(0);

    // First turn spawns ACP once and applies the pending model=ultimate, effort=low!
    r.sendFrame({ type: 'prompt', text: 'boot', turnId: 'turn-boot' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-boot'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-boot')?.payload).toMatchObject({
      content: 'reply:boot|model=ultimate|effort=low',
    });
    expect(readLog(r.h.log).filter(e => e.type === 'spawn')).toHaveLength(1);
  });

  it('switches ultimate (high) -> fast (clears reasoning_observed to null, rejects effort) -> gmodel_latest (rejects medium, applies low) -> BYOK rollback, all on ONE ACP process', async () => {
    const r = startRunner(['--model', 'Ultimate', '--effort', 'high']);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));

    // Open warm ACP session via turn 1
    r.sendFrame({ type: 'prompt', text: 't1', turnId: 'turn-1' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-1'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-1')?.payload).toMatchObject({
      content: 'reply:t1|model=ultimate|effort=high',
    });

    // 1) Switch Ultimate (high) -> Fast: MUST clear reasoning_observed to null!
    r.sendFrame({ type: 'config', requestId: 'cfg-fast', model: 'Fast' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'cfg-fast'));
    const markersAfterFast = parseOsc777Markers(r.h.stdout);
    expect(markersAfterFast.find(m => m.kind === 'config_result' && m.payload.requestId === 'cfg-fast')?.payload).toEqual({
      requestId: 'cfg-fast',
      status: 'applied',
      model: 'fast',
      reasoningEffort: null,
      choices: [],
    });
    const reasoningAfterFast = markersAfterFast.filter(m => m.kind === 'reasoning_observed');
    expect(reasoningAfterFast.at(-1)?.payload).toEqual({
      nativeSessionId: 'qoder-live-sess-1',
      reasoningEffort: null,
    });
    const runtimeAfterFast = markersAfterFast.filter(m => m.kind === 'runtime');
    expect(runtimeAfterFast.at(-1)?.payload).toMatchObject({
      threadId: 'qoder-live-sess-1',
      model: 'fast',
    });
    expect(runtimeAfterFast.at(-1)?.payload.reasoningEffort).toBeUndefined();

    // 2) Attempting /effort high while on fast MUST return invalid (never crash or call set_config_option)
    const setConfigCallsBefore = readLog(r.h.log).filter(e => e.type === 'rpc' && e.msg.method === 'session/set_config_option').length;
    r.sendFrame({ type: 'effort', requestId: 'eff-fast-invalid', effort: 'high' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'eff-fast-invalid'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'eff-fast-invalid')?.payload).toEqual({
      requestId: 'eff-fast-invalid',
      status: 'invalid',
      choices: [],
    });
    expect(readLog(r.h.log).filter(e => e.type === 'rpc' && e.msg.method === 'session/set_config_option')).toHaveLength(setConfigCallsBefore);

    // 3) Switch Fast -> GLM-5.4 (resolves to gmodel_latest, refreshes availableReasoningEfforts to none/low/high/max)
    r.sendFrame({ type: 'config', requestId: 'cfg-glm', model: 'GLM-5.4' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'cfg-glm'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'config_result' && m.payload.requestId === 'cfg-glm')?.payload).toEqual({
      requestId: 'cfg-glm',
      status: 'applied',
      model: 'gmodel_latest',
      reasoningEffort: 'high',
      choices: ['none', 'low', 'high', 'max'],
    });

    // 4) Reject `medium` on gmodel_latest (only none/low/high/max supported!)
    r.sendFrame({ type: 'effort', requestId: 'eff-glm-medium', effort: 'medium' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'eff-glm-medium'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'eff-glm-medium')?.payload).toEqual({
      requestId: 'eff-glm-medium',
      status: 'invalid',
      choices: ['none', 'low', 'high', 'max'],
    });

    // 5) Apply `low` on gmodel_latest
    r.sendFrame({ type: 'effort', requestId: 'eff-glm-low', effort: 'low' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'eff-glm-low'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'eff-glm-low')?.payload).toEqual({
      requestId: 'eff-glm-low',
      status: 'applied',
    });
    expect(parseOsc777Markers(r.h.stdout).filter(m => m.kind === 'reasoning_observed').at(-1)?.payload).toEqual({
      nativeSessionId: 'qoder-live-sess-1',
      reasoningEffort: 'low',
    });

    // 6) Dynamic BYOK non-reasoning model requested with effort=high MUST fail & roll back ACP to gmodel_latest (low)!
    r.sendFrame({ type: 'config', requestId: 'cfg-byok-rollback', model: 'byok/custom-fast', effort: 'high' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'cfg-byok-rollback'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'config_result' && m.payload.requestId === 'cfg-byok-rollback')?.payload).toMatchObject({
      requestId: 'cfg-byok-rollback',
      status: 'invalid',
      choices: [],
    });

    // 7) Follow-up turn proves ZERO restarts (single ACP spawn) and clean state after rollback!
    r.sendFrame({ type: 'prompt', text: 't2', turnId: 'turn-2' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-2'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-2')?.payload).toMatchObject({
      content: 'reply:t2|model=gmodel_latest|effort=low',
    });
    expect(readLog(r.h.log).filter(e => e.type === 'spawn')).toHaveLength(1);
  });

  it('defers config & effort frames cleanly during an active turn (zero concurrent ACP RPCs) and rolls back on post-setModel RPC errors', async () => {
    const r = startRunner(['--model', 'ultimate', '--effort', 'high']);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));

    // Start a slow turn (250ms) and send config + effort mid-turn
    r.sendFrame({ type: 'prompt', text: 'slow-turn', turnId: 'turn-slow' });
    await waitFor(() => r.h.stdout.includes('working...'));

    // Mid-turn model switch + effort switch MUST return future_only without calling set_model/set_config_option mid-prompt
    r.sendFrame({ type: 'config', requestId: 'busy-cfg', model: 'GLM-5.4' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'busy-cfg'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'config_result' && m.payload.requestId === 'busy-cfg')?.payload).toEqual({
      requestId: 'busy-cfg',
      status: 'future_only',
      model: 'gmodel_latest',
      reasoningEffort: null,
    });

    // Mid-turn invalid effort for deferred gmodel_latest rejects immediately
    r.sendFrame({ type: 'effort', requestId: 'busy-eff-bad', effort: 'medium' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'busy-eff-bad'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'busy-eff-bad')?.payload).toMatchObject({
      requestId: 'busy-eff-bad',
      status: 'invalid',
    });

    // Mid-turn valid effort for deferred gmodel_latest queues as future_only
    r.sendFrame({ type: 'effort', requestId: 'busy-eff-ok', effort: 'low' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'busy-eff-ok'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'busy-eff-ok')?.payload).toEqual({
      requestId: 'busy-eff-ok',
      status: 'future_only',
    });

    // Slow turn finishes on original model=ultimate|effort=high with ZERO concurrent config RPCs
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-slow'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-slow')?.payload).toMatchObject({
      content: 'working...reply:slow-turn|model=ultimate|effort=high',
    });
    expect(readLog(r.h.log).filter(e => e.type === 'rpc_while_prompt_in_flight')).toHaveLength(0);

    // Next turn runs with deferred gmodel_latest + low automatically applied on the SAME ACP process
    r.sendFrame({ type: 'prompt', text: 'after-busy', turnId: 'turn-after-busy' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-after-busy'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-after-busy')?.payload).toMatchObject({
      content: 'reply:after-busy|model=gmodel_latest|effort=low',
    });

    // Post-setModel RPC error on set_config_option MUST roll back ACP to gmodel_latest|low!
    r.sendFrame({ type: 'config', requestId: 'rpc-reject-rollback', model: 'byok/rpc-reject-effort', effort: 'high' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'rpc-reject-rollback'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'config_result' && m.payload.requestId === 'rpc-reject-rollback')?.payload).toMatchObject({
      requestId: 'rpc-reject-rollback',
      status: 'invalid',
    });

    // Optional inherited effort on non-reasoning BYOK model succeeds instead of rolling back!
    r.sendFrame({ type: 'config', requestId: 'opt-effort-byok', model: 'byok/custom-fast', effort: 'low', effortOptional: true });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'opt-effort-byok'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'config_result' && m.payload.requestId === 'opt-effort-byok')?.payload).toEqual({
      requestId: 'opt-effort-byok',
      status: 'applied',
      model: 'byok/custom-fast',
      reasoningEffort: null,
      choices: [],
    });

    // Verify rollback & optional switch state on the SAME single ACP process
    r.sendFrame({ type: 'prompt', text: 'final-check', turnId: 'turn-final' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-final'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-final')?.payload).toMatchObject({
      content: 'reply:final-check|model=byok/custom-fast|effort=null',
    });
    expect(readLog(r.h.log).filter(e => e.type === 'spawn')).toHaveLength(1);
  });

  it('accepts Qoder extra effort level `none` on models that advertise it while rejecting unsupported `ultracode`/`ultra`', async () => {
    const r = startRunner(['--model', 'gmodel_latest', '--effort', 'high']);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'warm', turnId: 'turn-warm' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-warm'));

    // `none` is advertised by gmodel_latest and accepted by Qoder /effort grammar.
    r.sendFrame({ type: 'effort', requestId: 'qoder-extra-none', effort: 'none' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'qoder-extra-none'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'qoder-extra-none')?.payload).toEqual({
      requestId: 'qoder-extra-none',
      status: 'applied',
    });

    // `ultracode` is valid in Qoder's global enum, but rejected on gmodel_latest with the exact live supported list.
    r.sendFrame({ type: 'effort', requestId: 'qoder-extra-ultracode', effort: 'ultracode' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'qoder-extra-ultracode'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'qoder-extra-ultracode')?.payload).toEqual({
      requestId: 'qoder-extra-ultracode',
      status: 'invalid',
      choices: ['none', 'low', 'high', 'max'],
    });

    r.sendFrame({ type: 'prompt', text: 'after-none', turnId: 'turn-after-none' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-after-none'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-after-none')?.payload).toMatchObject({
      content: 'reply:after-none|model=gmodel_latest|effort=none',
    });
    expect(readLog(r.h.log).filter(e => e.type === 'spawn')).toHaveLength(1);
  });

  it('settles a cold explicit BYOK effort as invalid instead of silently running with the model default', async () => {
    const r = startRunner();
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'config', requestId: 'cold-byok-explicit', model: 'byok/custom-fast', effort: 'high' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'cold-byok-explicit'));
    r.sendFrame({ type: 'prompt', text: 'cold-explicit-check', turnId: 'cold-explicit-check' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'cold-explicit-check'));
    const markers = parseOsc777Markers(r.h.stdout);
    const results = markers.filter(m => m.kind === 'config_result' && m.payload.requestId === 'cold-byok-explicit');
    expect(results).toHaveLength(2);
    expect(results[0]?.payload).toEqual({
      requestId: 'cold-byok-explicit', status: 'future_only', model: 'byok/custom-fast', reasoningEffort: 'high',
    });
    expect(results[1]?.payload).toMatchObject({
      requestId: 'cold-byok-explicit', status: 'invalid', deferredFinal: true,
      choices: [], rollback: 'succeeded', observedModel: 'ultimate', observedReasoningEffort: 'xhigh',
    });
    expect(markers.find(m => m.kind === 'final' && m.payload.turnId === 'cold-explicit-check')?.payload.content)
      .toBe('reply:cold-explicit-check|model=ultimate|effort=xhigh');
  });

  it('reports deferred RPC rejection to the daemon and preserves the observed runtime state', async () => {
    const r = startRunner(['--model', 'ultimate', '--effort', 'high']);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'slow-turn', turnId: 'deferred-reject-turn' });
    await waitFor(() => r.h.stdout.includes('working...'));
    r.sendFrame({ type: 'config', requestId: 'deferred-reject', model: 'byok/rpc-reject-effort', effort: 'high' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'deferred-reject'));
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'deferred-reject-turn'));
    r.sendFrame({ type: 'prompt', text: 'after-deferred-reject', turnId: 'after-deferred-reject' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'after-deferred-reject'));
    const markers = parseOsc777Markers(r.h.stdout);
    const results = markers.filter(m => m.kind === 'config_result' && m.payload.requestId === 'deferred-reject');
    expect(results.map(m => m.payload.status)).toEqual(['future_only', 'invalid']);
    expect(results[1]?.payload).toMatchObject({
      deferredFinal: true, rollback: 'succeeded', choices: ['low', 'high'],
      observedModel: 'ultimate', observedReasoningEffort: 'high',
    });
    expect(markers.find(m => m.kind === 'final' && m.payload.turnId === 'after-deferred-reject')?.payload.content)
      .toBe('reply:after-deferred-reject|model=ultimate|effort=high');
  });

  it('reports failed ACP compensation together with the actual post-failure state', async () => {
    const fixture = createFakeQoderFixture();
    const scriptPath = join(fixture.root, 'fake-qoder-live-acp.mjs');
    const original = readFileSync(scriptPath, 'utf8');
    const needle = "if (!Object.prototype.hasOwnProperty.call(MODELS, params.modelId)) {";
    const patched = original.replace(needle, `
    if (model === 'byok/rpc-reject-effort' && params.modelId === 'ultimate') {
      send({ id, error: { code: -32602, message: 'Injected rollback refusal' } });
      return;
    }
    ${needle}`);
    expect(patched).not.toBe(original);
    writeFileSync(scriptPath, patched);
    const r = startRunner(['--model', 'ultimate', '--effort', 'high'], fixture);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'before-rollback-refusal', turnId: 'before-rollback-refusal' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'before-rollback-refusal'));
    r.sendFrame({ type: 'config', requestId: 'rollback-refusal', model: 'byok/rpc-reject-effort', effort: 'high' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'rollback-refusal'));
    r.sendFrame({ type: 'prompt', text: 'after-rollback-refusal', turnId: 'after-rollback-refusal' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'after-rollback-refusal'));
    const markers = parseOsc777Markers(r.h.stdout);
    expect(markers.find(m => m.kind === 'config_result' && m.payload.requestId === 'rollback-refusal')?.payload).toMatchObject({
      status: 'invalid', rollback: 'failed', observedModel: 'byok/rpc-reject-effort', observedReasoningEffort: 'high',
    });
    expect(markers.find(m => m.kind === 'final' && m.payload.turnId === 'after-rollback-refusal')?.payload.content)
      .toBe('reply:after-rollback-refusal|model=byok/rpc-reject-effort|effort=high');
  });
  it('compensates an ambiguous set_model error after the ACP already published the new model', async () => {
    const fixture = createFakeQoderFixture();
    const scriptPath = join(fixture.root, 'fake-qoder-live-acp.mjs');
    const original = readFileSync(scriptPath, 'utf8');
    const needle = "if (!Object.prototype.hasOwnProperty.call(MODELS, params.modelId)) {";
    const patched = original.replace(needle, `
    if (model === 'ultimate' && params.modelId === 'byok/rpc-reject-effort') {
      model = params.modelId;
      effort = MODELS[model].defaultEffort;
      emitConfigUpdate();
      send({ id, error: { code: -32602, message: 'Ambiguous model commit' } });
      return;
    }
    ${needle}`);
    expect(patched).not.toBe(original);
    writeFileSync(scriptPath, patched);
    const r = startRunner(['--model', 'ultimate', '--effort', 'high'], fixture);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'before-ambiguous-commit', turnId: 'before-ambiguous-commit' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'before-ambiguous-commit'));
    r.sendFrame({ type: 'config', requestId: 'ambiguous-commit', model: 'byok/rpc-reject-effort', effort: 'high' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'ambiguous-commit'));
    r.sendFrame({ type: 'prompt', text: 'after-ambiguous-commit', turnId: 'after-ambiguous-commit' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'after-ambiguous-commit'));
    const markers = parseOsc777Markers(r.h.stdout);
    expect(markers.find(m => m.kind === 'config_result' && m.payload.requestId === 'ambiguous-commit')?.payload).toMatchObject({
      status: 'invalid', rollback: 'succeeded', observedModel: 'ultimate', observedReasoningEffort: 'high',
    });
    expect(markers.find(m => m.kind === 'final' && m.payload.turnId === 'after-ambiguous-commit')?.payload.content)
      .toBe('reply:after-ambiguous-commit|model=ultimate|effort=high');
  });

  it('settles an earlier explicit deferred request as superseded rather than applying later optional semantics', async () => {
    const r = startRunner(['--model', 'ultimate', '--effort', 'high']);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'slow-turn', turnId: 'optional-coalesce-turn' });
    await waitFor(() => r.h.stdout.includes('working...'));
    r.sendFrame({
      type: 'config', requestId: 'explicit-before-optional', model: 'byok/rpc-reject-effort', effort: 'high', effortOptional: false,
    });
    r.sendFrame({
      type: 'config', requestId: 'optional-after-explicit', model: 'byok/rpc-reject-effort', effort: 'high', effortOptional: true,
    });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'optional-coalesce-turn'));
    r.sendFrame({ type: 'prompt', text: 'after-optional-coalesce', turnId: 'after-optional-coalesce' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'after-optional-coalesce'));
    const markers = parseOsc777Markers(r.h.stdout);
    const statuses = (requestId: string) => markers
      .filter(m => m.kind === 'config_result' && m.payload.requestId === requestId)
      .map(m => ({ status: m.payload.status, deferredFinal: m.payload.deferredFinal, effort: m.payload.observedReasoningEffort }));
    expect(statuses('explicit-before-optional')).toEqual([
      { status: 'future_only', deferredFinal: undefined, effort: undefined },
      { status: 'superseded', deferredFinal: true, effort: undefined },
    ]);
    expect(statuses('optional-after-explicit')).toEqual([
      { status: 'future_only', deferredFinal: undefined, effort: undefined },
      { status: 'applied', deferredFinal: true, effort: 'high' },
    ]);
    expect(markers.find(m => m.kind === 'final' && m.payload.turnId === 'after-optional-coalesce')?.payload.content)
      .toBe('reply:after-optional-coalesce|model=byok/rpc-reject-effort|effort=high');
  });
  it('accepts a valid target effort when set_model result precedes the target config update', async () => {
    const fixture = createFakeQoderFixture();
    const scriptPath = join(fixture.root, 'fake-qoder-live-acp.mjs');
    const original = readFileSync(scriptPath, 'utf8');
    const needle = "    emitConfigUpdate();\n    send({ id, result: {} });\n    return;\n  }\n  if (method === 'session/set_config_option')";
    const patched = original.replace(needle, "    send({ id, result: {} });\n    emitConfigUpdate();\n    return;\n  }\n  if (method === 'session/set_config_option')");
    expect(patched).not.toBe(original);
    writeFileSync(scriptPath, patched);
    const r = startRunner(['--model', 'gmodel_latest', '--effort', 'high'], fixture);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'before-late-config', turnId: 'before-late-config' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'before-late-config'));
    await waitFor(() => parseOsc7501Events(r.h.stdout).filter(e => e.state === 'idle').length >= 2);
    await new Promise(resolve => setTimeout(resolve, 30));
    r.sendFrame({ type: 'config', requestId: 'late-target-config', model: 'ultimate', effort: 'medium' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'late-target-config'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'config_result' && m.payload.requestId === 'late-target-config')?.payload)
      .toMatchObject({ status: 'applied', model: 'ultimate', reasoningEffort: 'medium' });
  });

  it('applies a valid startup effort when set_model result precedes the target config update', async () => {
    const fixture = createFakeQoderFixture();
    const scriptPath = join(fixture.root, 'fake-qoder-live-acp.mjs');
    const original = readFileSync(scriptPath, 'utf8');
    const orderNeedle = "    emitConfigUpdate();\n    send({ id, result: {} });\n    return;\n  }\n  if (method === 'session/set_config_option')";
    const patched = original
      .replace(orderNeedle, "    send({ id, result: {} });\n    emitConfigUpdate();\n    return;\n  }\n  if (method === 'session/set_config_option')")
      .replace("let model = 'ultimate';", "let model = 'gmodel_latest';")
      .replace("let effort = 'xhigh';", "let effort = 'high';");
    expect(patched).not.toBe(original);
    writeFileSync(scriptPath, patched);
    const r = startRunner(['--model', 'ultimate', '--effort', 'medium'], fixture);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'startup-late-config', turnId: 'startup-late-config' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'startup-late-config'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'startup-late-config')?.payload.content)
      .toBe('reply:startup-late-config|model=ultimate|effort=medium');
  });

  it('compensates an effort-only ambiguous commit and reports the observed previous effort', async () => {
    const fixture = createFakeQoderFixture();
    const scriptPath = join(fixture.root, 'fake-qoder-live-acp.mjs');
    const original = readFileSync(scriptPath, 'utf8');
    const needle = "      effort = params.value;\n    }\n    emitConfigUpdate();";
    const patched = original.replace(needle, "      effort = params.value;\n      if (params.value === 'low') {\n        emitConfigUpdate();\n        send({ id, error: { code: -32602, message: 'Ambiguous effort commit' } });\n        return;\n      }\n    }\n    emitConfigUpdate();");
    expect(patched).not.toBe(original);
    writeFileSync(scriptPath, patched);
    const r = startRunner(['--model', 'ultimate', '--effort', 'high'], fixture);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'before-effort-ambiguous', turnId: 'before-effort-ambiguous' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'before-effort-ambiguous'));
    await waitFor(() => parseOsc7501Events(r.h.stdout).filter(e => e.state === 'idle').length >= 2);
    await new Promise(resolve => setTimeout(resolve, 30));
    r.sendFrame({ type: 'effort', requestId: 'ambiguous-effort-only', effort: 'low' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'ambiguous-effort-only'));
    r.sendFrame({ type: 'prompt', text: 'after-effort-ambiguous', turnId: 'after-effort-ambiguous' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'after-effort-ambiguous'));
    const markers = parseOsc777Markers(r.h.stdout);
    expect(markers.find(m => m.kind === 'effort_result' && m.payload.requestId === 'ambiguous-effort-only')?.payload)
      .toMatchObject({ status: 'invalid', observedModel: 'ultimate', observedReasoningEffort: 'high', rollback: 'succeeded' });
    expect(markers.find(m => m.kind === 'final' && m.payload.turnId === 'after-effort-ambiguous')?.payload.content)
      .toBe('reply:after-effort-ambiguous|model=ultimate|effort=high');
  });
  it('supersedes an older cold deferred intent before applying an attached task', async () => {
    const r = startRunner();
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'effort', requestId: 'cold-older-medium', effort: 'medium' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'cold-older-medium'));
    r.sendFrame({ type: 'effort', requestId: 'cold-new-low', effort: 'low', awaitApply: true });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'cold-new-low'));
    r.sendFrame({ type: 'prompt', text: 'cold-new-attached-task', turnId: 'cold-new-attached-task' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'cold-new-attached-task'));
    const markers = parseOsc777Markers(r.h.stdout);
    expect(markers.filter(m => (m.kind === 'config_result' || m.kind === 'effort_result') && m.payload.requestId === 'cold-older-medium').map(m => m.payload.status))
      .toEqual(['future_only', 'superseded']);
    expect(markers.filter(m => (m.kind === 'config_result' || m.kind === 'effort_result') && m.payload.requestId === 'cold-new-low').map(m => m.payload.status))
      .toEqual(['future_only', 'applied']);
    expect(markers.find(m => m.kind === 'final' && m.payload.turnId === 'cold-new-attached-task')?.payload.content)
      .toBe('reply:cold-new-attached-task|model=ultimate|effort=low');
  });

  it('defers instead of racing an in-flight session/new open for an attached task', async () => {
    const fixture = createFakeQoderFixture();
    const scriptPath = join(fixture.root, 'fake-qoder-live-acp.mjs');
    const original = readFileSync(scriptPath, 'utf8');
    const needle = "  if (method === 'session/new') {\n    send({ id, result: envelope() });\n    return;\n  }";
    const patched = original.replace(needle, "  if (method === 'session/new') {\n    setTimeout(() => send({ id, result: envelope() }), 200);\n    return;\n  }");
    expect(patched).not.toBe(original);
    writeFileSync(scriptPath, patched);
    const r = startRunner([], fixture);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'opening-turn', turnId: 'opening-turn' });
    await waitFor(() => readLog(r.h.log).some(e => e.type === 'rpc' && e.msg.method === 'session/new'));
    r.sendFrame({ type: 'effort', requestId: 'open-race-low', effort: 'low', awaitApply: true });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'open-race-low'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'open-race-low')?.payload)
      .toMatchObject({ status: 'future_only' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'open-race-low' && m.payload.deferredFinal === true));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'config_result' && m.payload.requestId === 'open-race-low' && m.payload.deferredFinal === true)?.payload)
      .toMatchObject({ status: 'applied', observedReasoningEffort: 'low' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'opening-turn'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'opening-turn')?.payload.content)
      .toBe('reply:opening-turn|model=ultimate|effort=xhigh');
    r.sendFrame({ type: 'prompt', text: 'after-open-race', turnId: 'after-open-race' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'after-open-race'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'after-open-race')?.payload.content)
      .toBe('reply:after-open-race|model=ultimate|effort=low');
  });

  it('supersedes an applying deferred effort instead of releasing it with the older intent', async () => {
    const fixture = createFakeQoderFixture();
    const scriptPath = join(fixture.root, 'fake-qoder-live-acp.mjs');
    const original = readFileSync(scriptPath, 'utf8');
    const needle = "      effort = params.value;\n    }\n    emitConfigUpdate();";
    const patched = original.replace(needle, "      if (params.value === 'low') {\n        setTimeout(() => { effort = 'low'; emitConfigUpdate(); send({ id, result: { configOptions: buildConfigOptions() } }); }, 500);\n        return;\n      }\n      effort = params.value;\n    }\n    emitConfigUpdate();");
    expect(patched).not.toBe(original);
    writeFileSync(scriptPath, patched);
    const r = startRunner(['--model', 'ultimate', '--effort', 'high'], fixture);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'warm-up', turnId: 'warm-up' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'warm-up'));
    await waitFor(() => parseOsc7501Events(r.h.stdout).filter(e => e.state === 'idle').length >= 2);
    await new Promise(resolve => setTimeout(resolve, 30));
    r.sendFrame({ type: 'prompt', text: 'slow-turn', turnId: 'slow-before-supersede' });
    await waitFor(() => r.h.stdout.includes('working...'));
    r.sendFrame({ type: 'effort', requestId: 'apply-low-first', effort: 'low' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'slow-before-supersede'));
    await waitFor(() => readLog(r.h.log).some(e => e.type === 'rpc' && e.msg.method === 'session/set_config_option' && e.msg.params.value === 'low'));
    r.sendFrame({ type: 'effort', requestId: 'apply-medium-second', effort: 'medium' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'apply-medium-second' && m.payload.deferredFinal === true));
    const markers = parseOsc777Markers(r.h.stdout);
    expect(markers.filter(m => (m.kind === 'config_result' || m.kind === 'effort_result') && m.payload.requestId === 'apply-low-first').map(m => m.payload.status))
      .toEqual(['future_only', 'superseded']);
    expect(markers.filter(m => (m.kind === 'config_result' || m.kind === 'effort_result') && m.payload.requestId === 'apply-medium-second').map(m => m.payload.status))
      .toEqual(['future_only', 'applied']);
    r.sendFrame({ type: 'prompt', text: 'after-supersede', turnId: 'after-supersede' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'after-supersede'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'after-supersede')?.payload.content)
      .toBe('reply:after-supersede|model=ultimate|effort=medium');
  });
  it('does not release a superseding effort on a rolled-back model', async () => {
    const fixture = createFakeQoderFixture();
    const scriptPath = join(fixture.root, 'fake-qoder-live-acp.mjs');
    const original = readFileSync(scriptPath, 'utf8');
    const needle = "    model = params.modelId;\n    effort = MODELS[model].defaultEffort;";
    const patched = original.replace(needle, "    if (model === 'ultimate' && params.modelId === 'byok/custom-fast') {\n      setTimeout(() => { model = params.modelId; effort = MODELS[model].defaultEffort; emitConfigUpdate(); send({ id, result: {} }); }, 150);\n      return;\n    }\n    model = params.modelId;\n    effort = MODELS[model].defaultEffort;");
    expect(patched).not.toBe(original);
    writeFileSync(scriptPath, patched);
    const r = startRunner(['--model', 'ultimate', '--effort', 'high'], fixture);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'warm-up', turnId: 'warm-up' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'warm-up'));
    await waitFor(() => parseOsc7501Events(r.h.stdout).filter(e => e.state === 'idle').length >= 2);
    await new Promise(resolve => setTimeout(resolve, 30));
    r.sendFrame({ type: 'prompt', text: 'slow-turn', turnId: 'slow-model-supersede' });
    await waitFor(() => r.h.stdout.includes('working...'));
    r.sendFrame({ type: 'config', requestId: 'apply-bad-model', model: 'byok/custom-fast', effort: 'high' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'slow-model-supersede'));
    await waitFor(() => readLog(r.h.log).some(e => e.type === 'rpc' && e.msg.method === 'session/set_model'));
    r.sendFrame({ type: 'effort', requestId: 'superseding-low', effort: 'low' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => (m.kind === 'config_result' || m.kind === 'effort_result') && m.payload.requestId === 'superseding-low'));
    expect(parseOsc777Markers(r.h.stdout).find(m => (m.kind === 'config_result' || m.kind === 'effort_result') && m.payload.requestId === 'superseding-low')?.payload.status)
      .not.toBe('applied');
    r.sendFrame({ type: 'prompt', text: 'after-model-supersede', turnId: 'after-model-supersede' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'after-model-supersede'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'after-model-supersede')?.payload.content)
      .toBe('reply:after-model-supersede|model=ultimate|effort=high');
  });

  it('cancels a delayed cold open and does not apply the requested effort afterward', async () => {
    const fixture = createFakeQoderFixture();
    const scriptPath = join(fixture.root, 'fake-qoder-live-acp.mjs');
    const original = readFileSync(scriptPath, 'utf8');
    const needle = "  if (method === 'session/new') {\n    send({ id, result: envelope() });\n    return;\n  }";
    const patched = original.replace(needle, "  if (method === 'session/new') {\n    setTimeout(() => send({ id, result: envelope() }), 200);\n    return;\n  }");
    expect(patched).not.toBe(original);
    writeFileSync(scriptPath, patched);
    const r = startRunner([], fixture);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'effort', requestId: 'cancel-before-open', effort: 'low', awaitApply: true });
    await waitFor(() => readLog(r.h.log).some(e => e.type === 'rpc' && e.msg.method === 'session/new'));
    r.sendFrame({ type: 'cancel_config', requestId: 'cancel-before-open' });
    r.sendFrame({ type: 'prompt', text: 'after-cancel-open', turnId: 'after-cancel-open' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'after-cancel-open'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'after-cancel-open')?.payload.content)
      .toBe('reply:after-cancel-open|model=ultimate|effort=xhigh');
  });

  it('reports an explicit startup effort rejection instead of silently using the model default', async () => {
    const r = startRunner(['--model', 'byok/custom-fast', '--effort', 'high']);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'explicit-startup-effort', turnId: 'explicit-startup-effort' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'explicit-startup-effort'));
    const markers = parseOsc777Markers(r.h.stdout);
    expect(markers.some(m => m.kind === 'effort_rejected' && m.payload.effort === 'high')).toBe(true);
    expect(markers.some(m => m.kind === 'final' && m.payload.turnId === 'explicit-startup-effort' && m.payload.errorCode === 'execution_failed')).toBe(true);
  });

  it('allows an explicitly optional inherited effort to be omitted on startup', async () => {
    const r = startRunner(['--model', 'byok/custom-fast', '--effort', 'high', '--effort-optional']);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'optional-startup-effort', turnId: 'optional-startup-effort' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'optional-startup-effort'));
    expect(parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_rejected')).toBe(false);
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'optional-startup-effort')?.payload.content)
      .toBe('reply:optional-startup-effort|model=byok/custom-fast|effort=null');
  });
  it('reconciles an RPC-cancelled effort with the native state before reconnecting', async () => {
    const fixture = createFakeQoderFixture();
    const scriptPath = join(fixture.root, 'fake-qoder-live-acp.mjs');
    const original = readFileSync(scriptPath, 'utf8');
    const needle = "      effort = params.value;\n    }\n    emitConfigUpdate();";
    const patched = original.replace(needle, "      effort = params.value;\n      if (params.value === 'low') {\n        emitConfigUpdate();\n        setTimeout(() => send({ id, result: { configOptions: buildConfigOptions() } }), 150);\n        return;\n      }\n    }\n    emitConfigUpdate();");
    expect(patched).not.toBe(original);
    writeFileSync(scriptPath, patched);
    const r = startRunner(['--model', 'ultimate', '--effort', 'high'], fixture);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'warm-up', turnId: 'warm-up' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'warm-up'));
    await waitFor(() => parseOsc7501Events(r.h.stdout).filter(e => e.state === 'idle').length >= 2);
    await new Promise(resolve => setTimeout(resolve, 30));
    r.sendFrame({ type: 'effort', requestId: 'cancel-during-rpc', effort: 'low' });
    await waitFor(() => readLog(r.h.log).some(e => e.type === 'rpc' && e.msg.method === 'session/set_config_option' && e.msg.params.value === 'low'));
    r.sendFrame({ type: 'cancel_config', requestId: 'cancel-during-rpc' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'cancel-during-rpc'));
    r.sendFrame({ type: 'prompt', text: 'after-rpc-cancel', turnId: 'after-rpc-cancel' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'after-rpc-cancel'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'cancel-during-rpc')?.payload)
      .toMatchObject({ status: 'error', rollback: 'succeeded', observedReasoningEffort: 'high' });
    expect(readLog(r.h.log).filter(e => e.type === 'rpc' && e.msg.method === 'session/set_config_option' && e.msg.params.value === 'low'))
      .toHaveLength(1);
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'after-rpc-cancel')?.payload.content)
      .toBe('reply:after-rpc-cancel|model=ultimate|effort=high');
  });

  it('reconciles a late cancel after an applied result instead of leaving native effort applied', async () => {
    const r = startRunner(['--model', 'ultimate', '--effort', 'high']);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'warm-up', turnId: 'warm-up' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'warm-up'));
    await waitFor(() => parseOsc7501Events(r.h.stdout).filter(e => e.state === 'idle').length >= 2);
    await new Promise(resolve => setTimeout(resolve, 30));
    r.sendFrame({ type: 'effort', requestId: 'late-cancel-after-applied', effort: 'low' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'late-cancel-after-applied'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'late-cancel-after-applied')?.payload.status)
      .toBe('applied');
    r.sendFrame({ type: 'cancel_config', requestId: 'late-cancel-after-applied' });
    r.sendFrame({ type: 'prompt', text: 'after-late-cancel', turnId: 'after-late-cancel' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'after-late-cancel'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'after-late-cancel')?.payload.content)
      .toBe('reply:after-late-cancel|model=ultimate|effort=high');
  });

  it('reconciles a late cancel after a cold attached apply using the opened native state', async () => {
    const r = startRunner(['--model', 'ultimate', '--effort', 'high']);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'effort', requestId: 'cold-late-cancel', effort: 'low', awaitApply: true });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'cold-late-cancel'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'cold-late-cancel')?.payload.status)
      .toBe('applied');
    r.sendFrame({ type: 'cancel_config', requestId: 'cold-late-cancel' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'cold-late-cancel' && m.payload.deferredFinal === true));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'config_result' && m.payload.requestId === 'cold-late-cancel' && m.payload.deferredFinal === true)?.payload)
      .toMatchObject({ status: 'error', rollback: 'succeeded', observedReasoningEffort: 'high' });
    r.sendFrame({ type: 'prompt', text: 'after-cold-late-cancel', turnId: 'after-cold-late-cancel' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'after-cold-late-cancel'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'after-cold-late-cancel')?.payload.content)
      .toBe('reply:after-cold-late-cancel|model=ultimate|effort=high');
  });

  it('cancels a config request queued behind an in-flight RPC without applying it', async () => {
    const fixture = createFakeQoderFixture();
    const scriptPath = join(fixture.root, 'fake-qoder-live-acp.mjs');
    const original = readFileSync(scriptPath, 'utf8');
    const needle = "      effort = params.value;\n    }\n    emitConfigUpdate();";
    const patched = original.replace(needle, "      if (params.value === 'low') {\n        setTimeout(() => { effort = 'low'; emitConfigUpdate(); send({ id, result: { configOptions: buildConfigOptions() } }); }, 250);\n        return;\n      }\n      effort = params.value;\n    }\n    emitConfigUpdate();");
    expect(patched).not.toBe(original);
    writeFileSync(scriptPath, patched);
    const r = startRunner(['--model', 'ultimate', '--effort', 'high'], fixture);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'warm-up', turnId: 'warm-up' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'warm-up'));
    await waitFor(() => parseOsc7501Events(r.h.stdout).filter(e => e.state === 'idle').length >= 2);
    await new Promise(resolve => setTimeout(resolve, 30));
    r.sendFrame({ type: 'effort', requestId: 'queued-first-low', effort: 'low' });
    await waitFor(() => readLog(r.h.log).some(e => e.type === 'rpc' && e.msg.method === 'session/set_config_option' && e.msg.params.value === 'low'));
    r.sendFrame({ type: 'effort', requestId: 'queued-second-medium', effort: 'medium' });
    r.sendFrame({ type: 'cancel_config', requestId: 'queued-second-medium' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'queued-second-medium'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'queued-second-medium')?.payload.status)
      .toBe('error');
    expect(readLog(r.h.log).some(e => e.type === 'rpc' && e.msg.method === 'session/set_config_option' && e.msg.params.value === 'medium')).toBe(false);
    r.sendFrame({ type: 'prompt', text: 'after-queued-cancel', turnId: 'after-queued-cancel' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'after-queued-cancel'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'after-queued-cancel')?.payload.content)
      .toBe('reply:after-queued-cancel|model=ultimate|effort=low');
  });

  it('reports an explicit incompatible built-in startup effort instead of filtering it silently', async () => {
    const r = startRunner(['--model', 'fast', '--effort', 'high']);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'builtin-explicit-effort', turnId: 'builtin-explicit-effort' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_rejected' || m.kind === 'final' && m.payload.turnId === 'builtin-explicit-effort'));
    expect(parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_rejected' && m.payload.effort === 'high')).toBe(true);
  });

  it('does not report an ordinary prompt RPC error as a startup effort rejection', async () => {
    const fixture = createFakeQoderFixture();
    const scriptPath = join(fixture.root, 'fake-qoder-live-acp.mjs');
    const original = readFileSync(scriptPath, 'utf8');
    const needle = "  if (method === 'session/prompt') {";
    const patched = original.replace(needle, "  if (method === 'session/prompt') {\n    send({ id, error: { code: -32602, message: 'Injected invalid prompt content' } });\n    return;\n  }\n  if (method === '__never_prompt') {");
    expect(patched).not.toBe(original);
    writeFileSync(scriptPath, patched);
    const r = startRunner(['--model', 'ultimate', '--effort', 'high'], fixture);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'ordinary-invalid-prompt', turnId: 'ordinary-invalid-prompt' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'ordinary-invalid-prompt'));
    expect(parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_rejected')).toBe(false);
  });
});

describe('Qoder worker deferred control-result forwarding', () => {
  it('forwards terminal deferred metadata and synchronizes observed state on rejection', async () => {
    const sent: any[] = [];
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'qodercli' },
      cliAdapter: { runnerFramedInput: true },
      pendingQoderEffort: new Map<string, string>(),
      pendingQoderConfig: new Set<string>(),
      pendingQoderDeferred: new Set<string>(),
      isCodexReasoningEffort,
      send: (msg: any) => sent.push(msg),
    };
    const handle = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker', scope,
    );
    scope.pendingQoderConfig.add('deferred-wire');
    expect(await handle('config_result', {
      requestId: 'deferred-wire', status: 'future_only', model: 'gmodel_latest', reasoningEffort: 'high',
    })).toBe(true);
    expect(scope.lastInitConfig).toMatchObject({ model: 'gmodel_latest', reasoningEffort: 'high' });
    expect(await handle('config_result', {
      requestId: 'deferred-wire', status: 'invalid', deferredFinal: true, rollback: 'failed',
      observedModel: 'byok/rpc-reject-effort', observedReasoningEffort: 'high', reason: 'rollback refused',
    })).toBe(true);
    expect(sent[1]).toEqual({
      type: 'qoder_config_result', requestId: 'deferred-wire', status: 'invalid', deferredFinal: true,
      rollback: 'failed', observedModel: 'byok/rpc-reject-effort', observedReasoningEffort: 'high', reason: 'rollback refused',
    });
    expect(scope.lastInitConfig).toMatchObject({ model: 'byok/rpc-reject-effort', reasoningEffort: 'high' });
    expect(await handle('config_result', {
      requestId: 'bad-rollback', status: 'invalid', rollback: 'unknown',
    })).toBe(false);
    expect(sent).toHaveLength(2);
  });

  it('retains deferred request ids and settles them when the backend exits', async () => {
    const sent: any[] = [];
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'qodercli' },
      cliAdapter: { runnerFramedInput: true },
      pendingQoderEffort: new Map<string, string>(),
      pendingQoderConfig: new Set<string>(),
      pendingQoderDeferred: new Set<string>(),
      isCodexReasoningEffort,
      send: (msg: any) => sent.push(msg),
    };
    const handle = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker', scope,
    );
    const failPending = loadWorkerFunction<(status?: 'error' | 'unavailable') => void>(
      'failPendingQoderControlRequests', scope,
    );
    scope.pendingQoderConfig.add('deferred-backend-exit');
    expect(await handle('config_result', {
      requestId: 'deferred-backend-exit', status: 'future_only', model: 'gmodel_latest', reasoningEffort: 'low',
    })).toBe(true);
    expect(scope.pendingQoderDeferred.has('deferred-backend-exit')).toBe(true);
    failPending('error');
    expect(scope.pendingQoderDeferred.size).toBe(0);
    expect(sent[1]).toMatchObject({
      type: 'qoder_config_result', requestId: 'deferred-backend-exit', status: 'error', deferredFinal: true,
    });
  });

  it('clears the Codex-typed worker launch effort for Qoder-only /effort results and keeps Codex levels', async () => {
    // Review regression for PR #4740: handleTrustedCodexAppMarker's qoder
    // effort_result branch must mirror the daemon-side stale-override clear.
    // Without the `isQoderReasoningEffort(requestedEffort)` delete, an in-worker
    // runner respawn would re-launch with the superseded Codex effort.
    const sent: any[] = [];
    const scope1: Record<string, any> = {
      lastInitConfig: { cliId: 'qodercli', reasoningEffort: 'high' },
      cliAdapter: { runnerFramedInput: true },
      pendingQoderEffort: new Map<string, string>([['qoder-extra-none', 'none']]),
      pendingQoderConfig: new Set<string>(),
      pendingQoderDeferred: new Set<string>(),
      isCodexReasoningEffort,
      isQoderReasoningEffort,
      send: (msg: any) => sent.push(msg),
    };
    const handle1 = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker', scope1,
    );
    expect(await handle1('effort_result', { requestId: 'qoder-extra-none', status: 'applied' })).toBe(true);
    expect(scope1.lastInitConfig.reasoningEffort).toBeUndefined();
    expect(scope1.lastInitConfig.qoderReasoningEffort).toBe('none');
    expect(sent).toEqual([
      { type: 'qoder_effort_result', requestId: 'qoder-extra-none', status: 'applied' },
    ]);

    // Positive control: a Codex-vocabulary Qoder level still writes the launch
    // effort and registers the deferred id for a future_only first result.
    const scope2: Record<string, any> = {
      lastInitConfig: { cliId: 'qodercli', qoderReasoningEffort: 'none' },
      cliAdapter: { runnerFramedInput: true },
      pendingQoderEffort: new Map<string, string>([['qoder-codex-high', 'high']]),
      pendingQoderConfig: new Set<string>(),
      pendingQoderDeferred: new Set<string>(),
      isCodexReasoningEffort,
      isQoderReasoningEffort,
      send: (msg: any) => sent.push(msg),
    };
    const handle2 = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker', scope2,
    );
    expect(await handle2('effort_result', { requestId: 'qoder-codex-high', status: 'future_only' })).toBe(true);
    expect(scope2.lastInitConfig.reasoningEffort).toBe('high');
    expect(scope2.lastInitConfig.qoderReasoningEffort).toBeUndefined();
    expect(scope2.pendingQoderDeferred.has('qoder-codex-high')).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      type: 'qoder_effort_result', requestId: 'qoder-codex-high', status: 'future_only',
    });

    // A real Qoder-only observation also survives the rollback-failed mirror.
    scope1.pendingQoderEffort.set('qoder-none-rollback-failed', 'none');
    scope1.lastInitConfig.reasoningEffort = 'high';
    delete scope1.lastInitConfig.qoderReasoningEffort;
    expect(await handle1('effort_result', {
      requestId: 'qoder-none-rollback-failed', status: 'invalid', rollback: 'failed', observedReasoningEffort: 'none',
    })).toBe(true);
    expect(scope1.lastInitConfig.reasoningEffort).toBeUndefined();
    expect(scope1.lastInitConfig.qoderReasoningEffort).toBe('none');
    expect(sent).toHaveLength(3);

    // An unknown request id is rejected by the pending map and forwards nothing.
    expect(await handle1('effort_result', { requestId: 'ghost-id', status: 'applied' })).toBe(false);
    expect(sent).toHaveLength(3);
  });

  it('forwards Qoder-only native observations without widening other CLI vocabularies', async () => {
    const native: any[] = [];
    const runtime: any[] = [];
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'qodercli', cliSessionId: 'qoder-native-observation' },
      cliAdapter: { runnerFramedInput: true },
      isNativeReasoningEffort,
      isNativeReasoningEffortForCli,
      isQoderReasoningEffort,
      publishNativeReasoningObservation: (value: any) => native.push(value),
      publishActiveRuntime: (value: any) => runtime.push(value),
    };
    const handle = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker', scope,
    );
    expect(await handle('reasoning_observed', {
      nativeSessionId: 'qoder-native-observation', reasoningEffort: 'none',
    })).toBe(true);
    expect(native).toEqual([{
      cliId: 'qodercli', nativeSessionId: 'qoder-native-observation', reasoningEffort: 'none', source: 'acp-config',
    }]);
    expect(await handle('runtime', {
      threadId: 'qoder-native-observation', reasoningEffort: 'ultracode',
    })).toBe(true);
    expect(runtime).toEqual([{ reasoningEffort: 'ultracode' }]);
    expect(await handle('runtime', {
      threadId: 'qoder-native-observation', reasoningEffort: 'ultra',
    })).toBe(false);
    expect(runtime).toHaveLength(1);
  });

  it('clears launch intent on qoder_config admission while preserving an effort deferred final', async () => {
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'qodercli', qoderReasoningEffort: 'none' },
      cliAdapter: { runnerFramedInput: true },
      backend: { write: vi.fn(() => true) },
      isFlushing: false, commandLineWritesPending: 0, cliRestartInProgress: false,
      pendingQoderConfig: new Set<string>(), pendingQoderDeferred: new Set<string>(),
      isCodexReasoningEffort, isQoderReasoningEffort,
      send: vi.fn(),
    };
    await loadWorkerMessageHandler('qoder_config', scope)({ type: 'qoder_config', requestId: 'model-only', model: 'gmodel_latest' });
    expect(scope.lastInitConfig.qoderReasoningEffort).toBeUndefined();
    const handle = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker', scope,
    );
    expect(await handle('config_result', {
      requestId: 'model-only', status: 'applied', model: 'gmodel_latest', reasoningEffort: 'none',
    })).toBe(true);
    expect(scope.lastInitConfig.qoderReasoningEffort).toBeUndefined();

    const effortScope: Record<string, any> = {
      lastInitConfig: { cliId: 'qodercli', qoderReasoningEffort: 'none' },
      cliAdapter: { runnerFramedInput: true },
      pendingQoderConfig: new Set<string>(), pendingQoderDeferred: new Set<string>(['effort-deferred']),
      isCodexReasoningEffort, isQoderReasoningEffort, send: vi.fn(),
    };
    const handleEffortFinal = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker', effortScope,
    );
    expect(await handleEffortFinal('config_result', {
      requestId: 'effort-deferred', status: 'applied', deferredFinal: true,
      reasoningEffort: 'none', observedReasoningEffort: 'none',
    })).toBe(true);
    expect(effortScope.lastInitConfig.qoderReasoningEffort).toBe('none');
  });
});

describe('worker-pool & command-handler live zero-restart Qoder /modelpin and /effort', () => {
  const app = 'qoder-live-app';
  let dataDir: string;
  let prevDataDir: string;
  let bot: Record<string, any>;

  beforeEach(() => {
    dataDir = makeTempDir('qoder-pool-');
    prevDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    store.init(app);
    __testOnly_resetRestartCoordinator();
    bot = { cliId: 'qodercli', model: 'ultimate', reasoningEffort: 'high', allowedUsers: ['ou_owner'] };
    vi.spyOn(registry, 'getBot').mockImplementation(() => ({ config: bot, allowedUsers: ['ou_owner'] }) as any);
    vi.spyOn(dispatcher, 'canOperate').mockReturnValue(true);
  });

  afterEach(() => {
    __testOnly_resetRestartCoordinator();
    vi.restoreAllMocks();
    config.session.dataDir = prevDataDir;
    store.init(app);
  });

  function makeQoderSession(initialModel = 'ultimate', initialEffort: 'high' | undefined = 'high') {
    const rootId = `om_${crypto.randomUUID()}`;
    const s = store.createSession('oc_chat', rootId, 'topic');
    Object.assign(s, {
      larkAppId: app,
      cliId: 'qodercli',
      cliSessionId: 'qoder-native-1',
      model: initialModel,
      backendType: 'pty',
      reasoningEffort: initialEffort,
      agentFrozen: true,
      workerGeneration: 1,
      modelPin: {
        model: initialModel,
        ...(initialEffort ? { effort: initialEffort } : {}),
        source: 'command',
        setBy: 'ou_owner',
        setAt: '2026-12-01T00:00:00Z',
      },
    });
    store.updateSession(s, { modelPinWrite: true });
    const worker: any = Object.assign(new EventEmitter(), {
      killed: false,
      send: vi.fn(),
      kill: vi.fn(),
    });
    const ds: any = {
      session: s,
      worker,
      workerReady: true,
      cliReady: true,
      workerGeneration: 1,
      activeModel: initialModel,
      activeReasoningEffort: initialEffort,
      initConfig: { cliId: 'qodercli', backendType: 'pty', model: initialModel, ...(initialEffort ? { reasoningEffort: initialEffort } : {}) },
      larkAppId: app,
      chatId: 'oc_chat',
      lastScreenStatus: 'idle',
      hasHistory: true,
    };
    return { ds, worker, rootId };
  }

  it('updateQoderEffort persists on applied, tracks in-flight guard, and leaves state untouched on invalid', async () => {
    const { ds, worker } = makeQoderSession('gmodel_latest', 'high');
    const pending = updateQoderEffort(ds, 'low', 2000, () => true, { source: 'command', setBy: 'ou_owner' });
    expect(isSessionEffortChangeInFlight(ds)).toBe(true);
    const sent = worker.send.mock.calls.at(-1)?.[0];
    expect(sent).toMatchObject({ type: 'qoder_effort', effort: 'low' });

    worker.emit('message', { type: 'qoder_effort_result', requestId: sent.requestId, status: 'applied' });
    expect(await pending).toMatchObject({ status: 'applied' });
    expect(isSessionEffortChangeInFlight(ds)).toBe(false);
    expect(ds.session.reasoningEffort).toBe('low');
    expect(ds.session.modelPin.effort).toBe('low');
    expect(ds.initConfig.reasoningEffort).toBe('low');
    expect(ds.activeReasoningEffort).toBe('low');

    // Invalid effort must NOT mutate persisted effort or modelPin
    const pendingInvalid = updateQoderEffort(ds, 'medium', 2000, () => true, { source: 'command', setBy: 'ou_owner' });
    const sent2 = worker.send.mock.calls.at(-1)?.[0];
    worker.emit('message', {
      type: 'qoder_effort_result',
      requestId: sent2.requestId,
      status: 'invalid',
      choices: ['none', 'low', 'high', 'max'],
    });
    expect(await pendingInvalid).toMatchObject({ status: 'invalid', choices: ['none', 'low', 'high', 'max'] });
    expect(ds.session.reasoningEffort).toBe('low');
    expect(ds.session.modelPin.effort).toBe('low');

    // Switching to Qoder-only effort ('none') atomically clears stale Codex
    // overrides and persists a replayable Qoder intent for relaunch.
    ds.session.cliLaunchSnapshot = {
      cliId: 'qodercli', state: 'resolved', model: 'gmodel_latest', reasoningEffort: 'low',
    } as any;
    store.updateSession(ds.session, { modelPinWrite: true });
    const pendingNone = updateQoderEffort(ds, 'none', 2000, () => true, { source: 'command', setBy: 'ou_owner' });
    const sent3 = worker.send.mock.calls.at(-1)?.[0];
    expect(sent3).toMatchObject({ type: 'qoder_effort', effort: 'none' });
    worker.emit('message', { type: 'qoder_effort_result', requestId: sent3.requestId, status: 'applied' });
    expect(await pendingNone).toMatchObject({ status: 'applied' });
    expect(ds.activeReasoningEffort).toBe('none');
    expect(ds.initConfig.reasoningEffort).toBeUndefined();
    expect(ds.initConfig.qoderReasoningEffort).toBe('none');
    expect(ds.session.reasoningEffort).toBeUndefined();
    expect(ds.session.modelPin).toMatchObject({ model: 'gmodel_latest' });
    expect(ds.session.modelPin.effort).toBeUndefined();
    const fresh = store.getSessionFresh(ds.session.sessionId);
    expect(fresh?.reasoningEffort).toBeUndefined();
    expect(fresh).toMatchObject({
      qoderEffortIntent: { model: 'gmodel_latest', effort: 'none' },
      cliLaunchSnapshot: { reasoningEffort: null },
    });
    const { latestPinEffortForRespawn } = await import('../src/core/worker-pool.js');
    expect(latestPinEffortForRespawn(ds, 'gmodel_latest')).toEqual({
      reasoningEffort: null, qoderReasoningEffort: 'none', reasoningEffortOptional: false,
    });
  });

  it.each(['low', 'medium', 'high', 'xhigh', 'max'] as const)('shared Qoder effort %s replaces a previous Qoder-only intent', async effort => {
    const { ds, worker } = makeQoderSession('ultimate', 'high');
    ds.session.qoderEffortIntent = { model: 'ultimate', effort: 'none' };
    ds.initConfig.qoderReasoningEffort = 'none';
    delete ds.initConfig.reasoningEffort;
    store.updateSession(ds.session, { modelPinWrite: true });
    const pending = updateQoderEffort(ds, effort, 2000);
    const sent = worker.send.mock.calls[0]?.[0];
    worker.emit('message', { type: 'qoder_effort_result', requestId: sent.requestId, status: 'applied' });
    expect(await pending).toMatchObject({ status: 'applied' });
    const fresh = store.getSessionFresh(ds.session.sessionId);
    expect(fresh?.qoderEffortIntent).toBeUndefined();
    expect(fresh?.reasoningEffort).toBe(effort);
    expect(fresh?.modelPin).toMatchObject({ model: 'ultimate', effort });
    expect(ds.initConfig.reasoningEffort).toBe(effort);
    expect(ds.initConfig.qoderReasoningEffort).toBeUndefined();
    const { latestPinEffortForRespawn } = await import('../src/core/worker-pool.js');
    expect(latestPinEffortForRespawn(ds, 'ultimate')).toEqual({
      reasoningEffort: effort, qoderReasoningEffort: null, reasoningEffortOptional: false,
    });
  });

  it('clears a model-mismatched Qoder-only intent during worker respawn without pin or shared fallback', async () => {
    const { ds } = makeQoderSession('ultimate', 'high');
    ds.session.modelPin = undefined;
    ds.session.reasoningEffort = undefined;
    ds.session.qoderEffortIntent = { model: 'ultimate', effort: 'none' };
    delete ds.modelPinCleared;
    ds.initConfig.qoderReasoningEffort = 'none';
    delete ds.initConfig.reasoningEffort;
    store.updateSession(ds.session, { modelPinWrite: true });
    expect(ds.session.modelPin).toBeUndefined();
    expect(store.getSessionFresh(ds.session.sessionId)?.modelPin).toBeUndefined();
    const { latestPinEffortForRespawn } = await import('../src/core/worker-pool.js');
    const patch = latestPinEffortForRespawn(ds, 'gmodel_latest');
    expect(patch).toEqual({ reasoningEffort: null, qoderReasoningEffort: null, reasoningEffortOptional: true });
    const snapshot: any = { cliId: 'qodercli', model: 'gmodel_latest', qoderReasoningEffort: 'none' };
    applyWorkerLaunchModel(snapshot, patch);
    expect(snapshot.qoderReasoningEffort).toBeUndefined();
    const args = createQodercliAdapter('/bin/true').buildArgs({
      sessionId: 's', resume: false, model: snapshot.model,
      reasoningEffort: snapshot.reasoningEffort, qoderReasoningEffort: snapshot.qoderReasoningEffort,
    });
    expect(args).not.toContain('--effort');
  });

  it('updateQoderConfig clears activeReasoningEffort when switching to non-reasoning fast and rollbackSessionModelPin restores cleanly', async () => {
    const { ds, worker } = makeQoderSession('ultimate', 'high');
    const pending = updateQoderConfig(ds, { model: 'fast' }, 2000);
    const sent = worker.send.mock.calls.at(-1)?.[0];
    expect(sent).toMatchObject({ type: 'qoder_config', model: 'fast' });

    worker.emit('message', {
      type: 'qoder_config_result',
      requestId: sent.requestId,
      status: 'applied',
      model: 'fast',
      reasoningEffort: null,
      choices: [],
    });
    expect(await pending).toMatchObject({ status: 'applied', model: 'fast', reasoningEffort: null });
    expect(ds.activeModel).toBe('fast');
    expect(ds.initConfig.model).toBe('fast');
    expect(ds.activeReasoningEffort).toBeUndefined();
    expect(ds.initConfig.reasoningEffort).toBeUndefined();

    rollbackSessionModelPin(ds, {
      modelPin: { model: 'ultimate', effort: 'high', source: 'command', setBy: 'ou_owner', setAt: '2026-12-01T00:00:00Z' },
      reasoningEffort: 'high',
    });
    expect(ds.session.modelPin).toMatchObject({ model: 'ultimate', effort: 'high' });
    expect(ds.session.reasoningEffort).toBe('high');
  });

  it('restores durable and worker Qoder-only intent when a modelpin hot switch is rejected', async () => {
    const { ds, worker, rootId } = makeQoderSession('ultimate', 'high');
    ds.session.reasoningEffort = undefined;
    delete ds.session.modelPin.effort;
    ds.session.qoderEffortIntent = { model: 'ultimate', effort: 'none' };
    delete ds.initConfig.reasoningEffort;
    ds.initConfig.qoderReasoningEffort = 'none';
    store.updateSession(ds.session, { modelPinWrite: true });
    const replies: string[] = [];
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async (_rootId: string, text: string) => { replies.push(text); },
    };
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_config') return;
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_config_result', requestId: msg.requestId, status: 'invalid', rollback: 'succeeded',
        observedModel: 'ultimate', observedReasoningEffort: 'high', reason: 'rejected target',
      }));
    });
    await handleCommand('/modelpin', rootId, {
      messageId: 'qoder-intent-rollback', senderId: 'ou_owner', content: '/modelpin gmodel_latest low', msgType: 'text',
    } as any, deps, app);
    expect(replies.at(-1)).toContain('已回滚原设置');
    const fresh = store.getSessionFresh(ds.session.sessionId);
    expect(fresh?.qoderEffortIntent).toEqual({ model: 'ultimate', effort: 'none' });
    expect(fresh?.reasoningEffort).toBeUndefined();
    expect(fresh?.modelPin).toMatchObject({ model: 'ultimate' });
    expect(fresh?.modelPin?.effort).toBeUndefined();
    expect(ds.initConfig.qoderReasoningEffort).toBe('none');
    expect(ds.initConfig.reasoningEffort).toBeUndefined();
  });

  it('does not recreate a launch intent from a model-only Qoder observation', async () => {
    const { ds, worker, rootId } = makeQoderSession('ultimate', 'high');
    ds.session.reasoningEffort = undefined;
    delete ds.session.modelPin.effort;
    ds.session.qoderEffortIntent = { model: 'ultimate', effort: 'none' };
    delete ds.initConfig.reasoningEffort;
    ds.initConfig.qoderReasoningEffort = 'none';
    store.updateSession(ds.session, { modelPinWrite: true });
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async () => {},
    };
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_config') return;
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_config_result', requestId: msg.requestId, status: 'applied',
        model: 'gmodel_latest', reasoningEffort: 'none', observedModel: 'gmodel_latest', observedReasoningEffort: 'none',
      }));
    });
    await handleCommand('/modelpin', rootId, {
      messageId: 'qoder-model-only-observation', senderId: 'ou_owner', content: '/modelpin gmodel_latest', msgType: 'text',
    } as any, deps, app);
    expect(ds.activeReasoningEffort).toBe('none');
    expect(ds.initConfig.qoderReasoningEffort).toBeUndefined();
    expect(store.getSessionFresh(ds.session.sessionId)?.qoderEffortIntent).toBeUndefined();
    const { latestPinEffortForRespawn } = await import('../src/core/worker-pool.js');
    expect(latestPinEffortForRespawn(ds, 'gmodel_latest')).toEqual({
      reasoningEffort: null, qoderReasoningEffort: null, reasoningEffortOptional: true,
    });
  });

  it('/modelpin on running qodercli hot-switches live without restarting CLI and rolls back on invalid', async () => {
    const { ds, worker, rootId } = makeQoderSession('ultimate', 'high');
    const replies: string[] = [];
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async (_rootId: string, text: string) => { replies.push(text); },
    };

    // 1) Live zero-restart /modelpin GLM-5.4 -> resolves alias to gmodel_latest, sends qoder_config (NOT restart!)
    worker.send.mockImplementation((msg: any) => {
      if (msg.type === 'qoder_config') {
        queueMicrotask(() => {
          worker.emit('message', {
            type: 'qoder_config_result',
            requestId: msg.requestId,
            status: 'applied',
            model: msg.model,
            reasoningEffort: msg.model === 'fast' ? null : (msg.effort ?? 'high'),
          });
        });
      }
    });

    await handleCommand(
      '/modelpin',
      rootId,
      { messageId: 'm1', senderId: 'ou_owner', content: '/modelpin GLM-5.4', msgType: 'text' } as any,
      deps,
      app,
    );
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'qoder_config', model: 'gmodel_latest' }));
    expect(worker.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'restart' }));
    expect(ds.session.modelPin).toMatchObject({ model: 'gmodel_latest' });
    expect(replies.at(-1)).toContain('无需重启 CLI');
    expect(replies.at(-1)).toContain('gmodel_latest');

    // 2) Live /modelpin byok/custom-fast high -> runner returns invalid -> cleanly rolls back modelPin to gmodel_latest!
    worker.send.mockImplementation((msg: any) => {
      if (msg.type === 'qoder_config') {
        queueMicrotask(() => {
          worker.emit('message', {
            type: 'qoder_config_result',
            requestId: msg.requestId,
            status: 'invalid',
            choices: [],
            reason: 'This model does not support reasoning_effort.',
          });
        });
      }
    });

    await handleCommand(
      '/modelpin',
      rootId,
      { messageId: 'm2', senderId: 'ou_owner', content: '/modelpin byok/custom-fast high', msgType: 'text' } as any,
      deps,
      app,
    );
    expect(ds.session.modelPin).toMatchObject({ model: 'gmodel_latest' });
    expect(store.getOwnedSession(ds.session.sessionId)?.modelPin).toMatchObject({ model: 'gmodel_latest' });
    expect(replies.at(-1)).toContain('已回滚');

    // 3) Live /effort low on running qodercli -> sends qoder_effort (NOT codex_app_effort or restart!)
    worker.send.mockClear();
    worker.send.mockImplementation((msg: any) => {
      if (msg.type === 'qoder_effort') {
        queueMicrotask(() => {
          worker.emit('message', {
            type: 'qoder_effort_result',
            requestId: msg.requestId,
            status: 'applied',
          });
        });
      }
    });

    await handleCommand(
      '/effort',
      rootId,
      { messageId: 'm3', senderId: 'ou_owner', content: '/effort low', msgType: 'text' } as any,
      deps,
      app,
    );
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'qoder_effort', effort: 'low' }));
    expect(ds.session.reasoningEffort).toBe('low');
    expect(ds.session.modelPin?.effort).toBe('low');

    // 4) Switch gmodel_latest (low) -> fast (no effort) -> back to gmodel_latest (restores saved low!) -> /modelpin --follow-bot (unpin live!)
    worker.send.mockClear();
    worker.send.mockImplementation((msg: any) => {
      if (msg.type === 'qoder_config') {
        queueMicrotask(() => {
          worker.emit('message', {
            type: 'qoder_config_result',
            requestId: msg.requestId,
            status: 'applied',
            model: msg.model,
            reasoningEffort: msg.model === 'fast' || msg.model === 'byok/custom-fast' ? null : (msg.effort ?? 'high'),
          });
        });
      }
    });

    await handleCommand(
      '/modelpin',
      rootId,
      { messageId: 'm4', senderId: 'ou_owner', content: '/modelpin fast', msgType: 'text' } as any,
      deps,
      app,
    );
    expect(worker.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'qoder_config', model: 'fast' }));
    expect(worker.send.mock.calls.at(-1)?.[0].effort).toBeUndefined();
    expect(ds.initConfig.reasoningEffort).toBeUndefined();
    expect(ds.activeReasoningEffort).toBeUndefined();
    expect(ds.session.reasoningEffort).toBe('low');
    expect(replies.at(-1)).toContain('fast');
    expect(replies.at(-1)).not.toContain('low');

    await handleCommand(
      '/modelpin',
      rootId,
      { messageId: 'm5', senderId: 'ou_owner', content: '/modelpin gmodel_latest', msgType: 'text' } as any,
      deps,
      app,
    );
    expect(worker.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'qoder_config',
      model: 'gmodel_latest',
      effort: 'low',
      effortOptional: true,
    }));
    expect(ds.initConfig.reasoningEffort).toBe('low');
    expect(ds.activeReasoningEffort).toBe('low');

    // Switch to dynamic BYOK non-reasoning model with inherited effort -> reply MUST NOT display stale effort!
    await handleCommand(
      '/modelpin',
      rootId,
      { messageId: 'm6', senderId: 'ou_owner', content: '/modelpin byok/custom-fast', msgType: 'text' } as any,
      deps,
      app,
    );
    expect(replies.at(-1)).toContain('byok/custom-fast');
    expect(replies.at(-1)).not.toContain('low');
    expect(ds.activeReasoningEffort).toBeUndefined();

    // Unpin (/modelpin --follow-bot) hot-switches live back to bot default ('ultimate') without restarting CLI!
    await handleCommand(
      '/modelpin',
      rootId,
      { messageId: 'm7', senderId: 'ou_owner', content: '/modelpin --follow-bot', msgType: 'text' } as any,
      deps,
      app,
    );
    expect(ds.session.modelPin).toBeUndefined();
    expect(worker.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'qoder_config',
      model: 'ultimate',
      effort: 'low',
      effortOptional: true,
    }));
    expect(worker.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'restart' }));
    expect(replies.at(-1)).toContain('已解除话题固定并在线切换');
  });

  it('settles updateQoderEffort and updateQoderConfig cleanly with no hang when worker exits mid-flight', async () => {
    const { ds, worker } = makeQoderSession('gmodel_latest', 'high');
    const pEffort = updateQoderEffort(ds, 'low', 30_000);
    expect(isSessionEffortChangeInFlight(ds)).toBe(true);
    worker.emit('exit', 1, null);
    expect(await pEffort).toEqual({ status: 'error' });
    expect(isSessionEffortChangeInFlight(ds)).toBe(false);

    const { ds: ds2, worker: worker2 } = makeQoderSession('ultimate', 'high');
    const pConfig = updateQoderConfig(ds2, { model: 'gmodel_latest', effort: 'low' }, 30_000);
    expect(isSessionEffortChangeInFlight(ds2)).toBe(true);
    worker2.emit('disconnect');
    expect(await pConfig).toEqual({ status: 'error' });
    expect(isSessionEffortChangeInFlight(ds2)).toBe(false);
  });

  it('binds a future-only effort change to the pending target pin and restart resolution', async () => {
    const { ds, worker, rootId } = makeQoderSession('ultimate', 'high');
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async () => {},
    };
    const requestIds: string[] = [];
    worker.send.mockImplementation((msg: any) => {
      if (msg.type === 'qoder_config') {
        requestIds.push(msg.requestId);
        queueMicrotask(() => worker.emit('message', {
          type: 'qoder_config_result', requestId: msg.requestId, status: 'future_only',
          model: msg.model, reasoningEffort: msg.effort ?? null,
        }));
      } else if (msg.type === 'qoder_effort') {
        requestIds.push(msg.requestId);
        queueMicrotask(() => worker.emit('message', {
          type: 'qoder_effort_result', requestId: msg.requestId, status: 'future_only',
        }));
      }
    });
    await handleCommand('/modelpin', rootId, {
      messageId: 'future-model', senderId: 'ou_owner', content: '/modelpin gmodel_latest high', msgType: 'text',
    } as any, deps, app);
    await handleCommand('/effort', rootId, {
      messageId: 'future-effort', senderId: 'ou_owner', content: '/effort low', msgType: 'text',
    } as any, deps, app);
    expect(ds.activeModel).toBe('ultimate');
    expect(ds.initConfig.model).toBe('gmodel_latest');
    expect(ds.session.modelPin).toMatchObject({ model: 'gmodel_latest', effort: 'low' });
    const { latestPinEffortForRespawn } = await import('../src/core/worker-pool.js');
    expect(latestPinEffortForRespawn(ds, 'gmodel_latest').reasoningEffort).toBe('low');
    expect(store.getSessionFresh(ds.session.sessionId)?.modelPin).toMatchObject({ model: 'gmodel_latest', effort: 'low' });
    // Both coalesced future_only requests later settle with the same observed
    // target; their late success updates runtime state without rewriting the pin.
    for (const requestId of requestIds) {
      worker.emit('message', {
        type: 'qoder_config_result', requestId, status: 'applied', deferredFinal: true,
        model: 'gmodel_latest', reasoningEffort: 'low', observedModel: 'gmodel_latest', observedReasoningEffort: 'low',
      });
    }
    await waitFor(() => ds.activeModel === 'gmodel_latest' && ds.activeReasoningEffort === 'low');
    expect(ds.session.modelPin).toMatchObject({ model: 'gmodel_latest', effort: 'low' });
  });

  it('delivers a deferred terminal failure to the command layer without stale pin rollback', async () => {
    const { ds, worker, rootId } = makeQoderSession('ultimate', 'high');
    const replies: string[] = [];
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async (_rootId: string, text: string) => { replies.push(text); },
    };
    let requestId = '';
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_config') return;
      requestId = msg.requestId;
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_config_result', requestId, status: 'future_only', model: 'gmodel_latest', reasoningEffort: 'high',
      }));
    });
    await handleCommand('/modelpin', rootId, {
      messageId: 'deferred-command', senderId: 'ou_owner', content: '/modelpin gmodel_latest high', msgType: 'text',
    } as any, deps, app);
    worker.emit('message', {
      type: 'qoder_config_result', requestId, status: 'invalid', deferredFinal: true,
      rollback: 'succeeded', observedModel: 'ultimate', observedReasoningEffort: 'high', reason: 'deferred rejection',
    });
    await waitFor(() => replies.some(text => text.includes('延迟应用失败')));
    expect(replies.at(-1)).toContain('设置已保留');
    expect(ds.session.modelPin).toMatchObject({ model: 'gmodel_latest', effort: 'high' });
    expect(store.getSessionFresh(ds.session.sessionId)?.modelPin).toMatchObject({ model: 'gmodel_latest', effort: 'high' });
    expect(ds.activeModel).toBe('ultimate');
    expect(ds.activeReasoningEffort).toBe('high');
    expect(ds.initConfig.model).toBe('gmodel_latest');
  });

  it('does not roll back the pin or claim recovery when ACP compensation failed', async () => {
    const { ds, worker, rootId } = makeQoderSession('ultimate', 'high');
    const replies: string[] = [];
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async (_rootId: string, text: string) => { replies.push(text); },
    };
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_config') return;
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_config_result', requestId: msg.requestId, status: 'invalid', rollback: 'failed',
        observedModel: 'byok/rpc-reject-effort', observedReasoningEffort: 'high', reason: 'rollback refused',
      }));
    });
    await handleCommand('/modelpin', rootId, {
      messageId: 'failed-compensation', senderId: 'ou_owner', content: '/modelpin byok/rpc-reject-effort high', msgType: 'text',
    } as any, deps, app);
    expect(ds.session.modelPin).toMatchObject({ model: 'byok/rpc-reject-effort', effort: 'high' });
    expect(store.getSessionFresh(ds.session.sessionId)?.modelPin).toMatchObject({ model: 'byok/rpc-reject-effort', effort: 'high' });
    expect(ds.activeModel).toBe('byok/rpc-reject-effort');
    expect(ds.activeReasoningEffort).toBe('high');
    expect(replies.at(-1)).toContain('未能恢复原配置');
    expect(replies.at(-1)).not.toContain('已回滚');
  });

  it('reports rollback persistence failure using the real session-store write path', async () => {
    const { ds, worker, rootId } = makeQoderSession('ultimate', 'high');
    const replies: string[] = [];
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async (_rootId: string, text: string) => { replies.push(text); },
    };
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_config') return;
      const circular: any = {};
      circular.self = circular;
      ds.session.reviewInjectedCircular = circular;
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_config_result', requestId: msg.requestId, status: 'invalid', rollback: 'succeeded',
        observedModel: 'ultimate', observedReasoningEffort: 'high', reason: 'rejected',
      }));
    });
    await handleCommand('/modelpin', rootId, {
      messageId: 'rollback-store-failure', senderId: 'ou_owner', content: '/modelpin byok/custom-fast high', msgType: 'text',
    } as any, deps, app);
    expect(replies.at(-1)).toContain('回滚失败');
    expect(replies.at(-1)).not.toContain('已回滚');
    expect(ds.session.modelPin).toMatchObject({ model: 'byok/custom-fast', effort: 'high' });
    expect(store.getSessionFresh(ds.session.sessionId)?.modelPin).toMatchObject({ model: 'byok/custom-fast', effort: 'high' });
  });

  it('keeps future_only effort valid across first native-id binding and passive model discovery', async () => {
    const deferred = vi.fn();
    const { ds, worker } = makeQoderSession('gmodel_latest', 'high');
    ds.session.cliSessionId = undefined;
    worker.send.mockImplementation((msg: any) => {
      ds.session.cliSessionId = 'qoder-native-bound';
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_effort_result', requestId: msg.requestId, status: 'future_only',
      }));
    });
    const pending = updateQoderEffort(ds, 'low', 2000, () => true, undefined, deferred);
    const sent = worker.send.mock.calls[0]?.[0];
    expect(await pending).toMatchObject({ status: 'future_only' });
    worker.emit('message', {
      type: 'qoder_config_result', requestId: sent.requestId, status: 'applied', deferredFinal: true,
      observedModel: 'gmodel_latest', observedReasoningEffort: 'low',
    });
    await waitFor(() => deferred.mock.calls.length === 1);
    expect(ds.session.modelPin).toMatchObject({ model: 'gmodel_latest', effort: 'low' });
    expect(ds.activeReasoningEffort).toBe('low');

    const { ds: passive, worker: passiveWorker } = makeQoderSession('ultimate', 'high');
    passive.activeModel = undefined;
    delete passive.initConfig.model;
    delete passive.session.model;
    delete passive.session.modelPin;
    store.updateSession(passive.session, { modelPinWrite: true });
    const passiveDeferred = vi.fn();
    passiveWorker.send.mockImplementation((msg: any) => {
      // First active_runtime is passive observation, not a competing user edit.
      passive.activeModel = 'ultimate';
      queueMicrotask(() => passiveWorker.emit('message', {
        type: 'qoder_effort_result', requestId: msg.requestId, status: 'future_only',
      }));
    });
    expect(await updateQoderEffort(passive, 'low', 2000, () => true, undefined, passiveDeferred))
      .toMatchObject({ status: 'future_only' });
    const passiveSent = passiveWorker.send.mock.calls[0]?.[0];
    passiveWorker.emit('message', {
      type: 'qoder_config_result', requestId: passiveSent.requestId, status: 'applied', deferredFinal: true,
      observedModel: 'ultimate', observedReasoningEffort: 'low',
    });
    await waitFor(() => passiveDeferred.mock.calls.length === 1);
    expect(passive.session.reasoningEffort).toBe('low');
    expect(passive.activeReasoningEffort).toBe('low');
  });

  it('reports a cold /effort deferred failure after the first native id binds', async () => {
    const { ds, worker, rootId } = makeQoderSession('ultimate', 'high');
    ds.session.cliSessionId = undefined;
    const replies: string[] = [];
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async (_rootId: string, text: string) => { replies.push(text); },
    };
    let requestId = '';
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_effort') return;
      requestId = msg.requestId;
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_effort_result', requestId, status: 'future_only',
      }));
    });
    await handleCommand('/effort', rootId, {
      messageId: 'cold-effort-binding', senderId: 'ou_owner', content: '/effort low', msgType: 'text',
    } as any, deps, app);
    ds.session.cliSessionId = 'qoder-native-bound';
    worker.emit('message', {
      type: 'qoder_config_result', requestId, status: 'invalid', deferredFinal: true,
      rollback: 'succeeded', observedModel: 'ultimate', observedReasoningEffort: 'high', reason: 'rejected after open',
    });
    await waitFor(() => replies.some(text => text.includes('本轮结束后应用推理强度')));
    expect(replies.at(-1)).toContain('设置已保留');
  });

  it('settles a deferred command with an explicit error when its worker exits', async () => {
    const { ds, worker } = makeQoderSession('gmodel_latest', 'high');
    const deferred = vi.fn();
    const pending = updateQoderConfig(ds, { model: 'gmodel_latest', effort: 'low' }, 2000, () => true, deferred);
    const sent = worker.send.mock.calls[0]?.[0];
    worker.emit('message', {
      type: 'qoder_config_result', requestId: sent.requestId, status: 'future_only',
      model: 'gmodel_latest', reasoningEffort: 'low',
    });
    expect(await pending).toMatchObject({ status: 'future_only' });
    worker.emit('exit', 1, null);
    await waitFor(() => deferred.mock.calls.length === 1);
    expect(deferred.mock.calls[0]?.[0]).toMatchObject({ status: 'error', deferredFinal: true });
  });

  it('keeps a Qoder-only deferred intent durable and truthful after terminal rejection', async () => {
    const { ds, worker, rootId } = makeQoderSession('gmodel_latest', 'high');
    ds.session.cliLaunchSnapshot = {
      cliId: 'qodercli', state: 'resolved', model: 'gmodel_latest', reasoningEffort: 'high',
    } as any;
    store.updateSession(ds.session, { modelPinWrite: true });
    const replies: string[] = [];
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async (_rootId: string, text: string) => { replies.push(text); },
    };
    let requestId = '';
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_effort') return;
      requestId = msg.requestId;
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_effort_result', requestId, status: 'future_only',
      }));
    });
    await handleCommand('/effort', rootId, {
      messageId: 'qoder-none-deferred-invalid', senderId: 'ou_owner', content: '/effort none', msgType: 'text',
    } as any, deps, app);
    expect(ds.session.reasoningEffort).toBeUndefined();
    expect(store.getSessionFresh(ds.session.sessionId)).toMatchObject({
      qoderEffortIntent: { model: 'gmodel_latest', effort: 'none' },
      cliLaunchSnapshot: { reasoningEffort: null },
    });
    worker.emit('message', {
      type: 'qoder_config_result', requestId, status: 'invalid', deferredFinal: true,
      rollback: 'succeeded', observedModel: 'gmodel_latest', observedReasoningEffort: 'high', reason: 'deferred rejection',
    });
    await waitFor(() => replies.some(text => text.includes('设置已保留')));
    expect(replies.at(-1)).toContain('下次启动时重试');
    expect(ds.activeReasoningEffort).toBe('high');
    const fresh = store.getSessionFresh(ds.session.sessionId);
    expect(fresh?.qoderEffortIntent).toEqual({ model: 'gmodel_latest', effort: 'none' });
    expect(fresh?.modelPin?.effort).toBeUndefined();
    const { latestPinEffortForRespawn } = await import('../src/core/worker-pool.js');
    expect(latestPinEffortForRespawn(ds, 'gmodel_latest')).toEqual({
      reasoningEffort: null, qoderReasoningEffort: 'none', reasoningEffortOptional: false,
    });
  });

  it('synchronizes a deferred Qoder-only applied result without clearing active or durable intent', async () => {
    const { ds, worker } = makeQoderSession('gmodel_latest', 'high');
    const deferred = vi.fn();
    const pending = updateQoderEffort(ds, 'none', 2000, () => true, undefined, deferred);
    const sent = worker.send.mock.calls[0]?.[0];
    worker.emit('message', { type: 'qoder_effort_result', requestId: sent.requestId, status: 'future_only' });
    expect(await pending).toMatchObject({ status: 'future_only' });
    worker.emit('message', {
      type: 'qoder_config_result', requestId: sent.requestId, status: 'applied', deferredFinal: true,
      model: 'gmodel_latest', reasoningEffort: 'none', observedModel: 'gmodel_latest', observedReasoningEffort: 'none',
    });
    await waitFor(() => deferred.mock.calls.length === 1);
    expect(deferred.mock.calls[0]?.[0]).toMatchObject({ status: 'applied', observedReasoningEffort: 'none' });
    expect(ds.activeReasoningEffort).toBe('none');
    expect(ds.initConfig.qoderReasoningEffort).toBe('none');
    expect(store.getSessionFresh(ds.session.sessionId)?.qoderEffortIntent)
      .toEqual({ model: 'gmodel_latest', effort: 'none' });
  });

  it('replays a Qoder-only deferred intent after worker exit during the wait window', async () => {
    const { ds, worker, rootId } = makeQoderSession('gmodel_latest', 'high');
    const replies: string[] = [];
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async (_rootId: string, text: string) => { replies.push(text); },
    };
    let requestId = '';
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_effort') return;
      requestId = msg.requestId;
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_effort_result', requestId, status: 'future_only',
      }));
    });
    await handleCommand('/effort', rootId, {
      messageId: 'qoder-none-worker-exit', senderId: 'ou_owner', content: '/effort none', msgType: 'text',
    } as any, deps, app);
    worker.emit('exit', 1, null);
    await waitFor(() => replies.some(text => text.includes('设置已保留')));
    expect(store.getSessionFresh(ds.session.sessionId)?.qoderEffortIntent)
      .toEqual({ model: 'gmodel_latest', effort: 'none' });
    const { latestPinEffortForRespawn, __testOnly_sessionAgentConfig } = await import('../src/core/worker-pool.js');
    const respawn = latestPinEffortForRespawn(ds, 'gmodel_latest');
    expect(respawn).toEqual({ reasoningEffort: null, qoderReasoningEffort: 'none', reasoningEffortOptional: false });
    const workerSnapshot = { reasoningEffort: 'high' as const };
    applyWorkerLaunchModel(workerSnapshot, respawn);
    expect(workerSnapshot.reasoningEffort).toBeUndefined();
    expect(workerSnapshot).toMatchObject({ qoderReasoningEffort: 'none', reasoningEffortOptional: false });
    const relaunch = __testOnly_sessionAgentConfig(ds, bot as any);
    expect(relaunch).toMatchObject({
      reasoningEffort: undefined, qoderReasoningEffort: 'none', reasoningEffortOptional: false,
    });
  });

  it('synchronizes observed requested effort into ACP desired state and worker launch config on rollback failure', async () => {
    const fixture = createFakeQoderFixture();
    const scriptPath = join(fixture.root, 'fake-qoder-live-acp.mjs');
    const original = readFileSync(scriptPath, 'utf8');
    const needle = "      effort = params.value;\n    }\n    emitConfigUpdate();";
    const patched = original.replace(needle, "      effort = params.value;\n      if (params.value === 'low') {\n        emitConfigUpdate();\n        send({ id, error: { code: -32602, message: 'Ambiguous effort commit' } });\n        return;\n      }\n    }\n    emitConfigUpdate();");
    expect(patched).not.toBe(original);
    writeFileSync(scriptPath, patched);
    const session = new QoderAcpSession({
      executable: fixture.executable,
      cwd: fixture.root,
      env: { ...process.env, QODER_LIVE_TEST_LOG: fixture.log },
      model: 'ultimate', effort: 'high', idleTimeoutMs: 0,
    });
    try {
      await session.open();
      await expect(session.setConfigOption('reasoning_effort', 'low')).rejects.toThrow('Ambiguous effort commit');
      expect(session.getDesiredConfig()).toMatchObject({ effort: 'low' });
    } finally {
      await session.close(true);
    }

    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'qodercli', reasoningEffort: 'high' },
      cliAdapter: { runnerFramedInput: true },
      pendingQoderEffort: new Map([['rollback-failed-sync', 'low']]),
      pendingQoderConfig: new Set<string>(),
      pendingQoderDeferred: new Set<string>(),
      isCodexReasoningEffort,
      send: () => {},
    };
    const handle = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker', scope,
    );
    expect(await handle('effort_result', {
      requestId: 'rollback-failed-sync', status: 'invalid', rollback: 'failed', observedReasoningEffort: 'low',
    })).toBe(true);
    expect(scope.lastInitConfig.reasoningEffort).toBe('low');
  });

  it('preserves a committed Qoder-only value through runner, daemon persistence, and worker relaunch state', async () => {
    const fixture = createFakeQoderFixture();
    const scriptPath = join(fixture.root, 'fake-qoder-live-acp.mjs');
    const original = readFileSync(scriptPath, 'utf8');
    const needle = "if (params.configId === 'reasoning_effort') {";
    const patched = original.replace(needle, `${needle}
      if (params.value === 'none') {
        effort = 'none';
        emitConfigUpdate();
        send({ id, error: { code: -32602, message: 'Ambiguous none commit' } });
        return;
      }
      if (params.value === 'high' && effort === 'none') {
        send({ id, error: { code: -32602, message: 'Injected high rollback refusal' } });
        return;
      }`);
    expect(patched).not.toBe(original);
    writeFileSync(scriptPath, patched);
    const r = startRunner(['--model', 'ultimate', '--effort', 'high'], fixture);
    await waitFor(() => parseOsc7501Events(r.h.stdout).some(e => e.state === 'idle'));
    r.sendFrame({ type: 'prompt', text: 'warm-none-rollback', turnId: 'warm-none-rollback' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'warm-none-rollback'));

    const { ds, worker } = makeQoderSession('ultimate', 'high');
    ds.session.cliLaunchSnapshot = {
      cliId: 'qodercli', state: 'resolved', model: 'ultimate', reasoningEffort: 'high',
    } as any;
    store.updateSession(ds.session, { modelPinWrite: true });
    const pending = updateQoderEffort(ds, 'none', 2000);
    const sent = worker.send.mock.calls[0]?.[0];
    r.sendFrame({ type: 'effort', requestId: sent.requestId, effort: 'none' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === sent.requestId));
    const result = parseOsc777Markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === sent.requestId)!.payload;
    expect(result).toMatchObject({ status: 'invalid', rollback: 'failed', observedReasoningEffort: 'none' });
    const markers = parseOsc777Markers(r.h.stdout);
    expect(markers.some(m => m.kind === 'reasoning_observed' && m.payload.reasoningEffort === 'none')).toBe(true);
    expect(markers.some(m => m.kind === 'runtime' && m.payload.reasoningEffort === 'none')).toBe(true);

    worker.emit('message', { type: 'qoder_effort_result', ...result });
    expect(await pending).toMatchObject({ status: 'invalid', rollback: 'failed', observedReasoningEffort: 'none' });
    expect(ds.activeReasoningEffort).toBe('none');
    expect(ds.initConfig.reasoningEffort).toBeUndefined();
    expect(ds.initConfig.qoderReasoningEffort).toBe('none');
    const fresh = store.getSessionFresh(ds.session.sessionId);
    expect(fresh?.reasoningEffort).toBeUndefined();
    expect(fresh).toMatchObject({
      qoderEffortIntent: { model: 'ultimate', effort: 'none' },
      cliLaunchSnapshot: { reasoningEffort: null },
    });
    expect(fresh?.modelPin?.effort).toBeUndefined();
    const { latestPinEffortForRespawn } = await import('../src/core/worker-pool.js');
    expect(latestPinEffortForRespawn(ds, 'ultimate')).toEqual({
      reasoningEffort: null, qoderReasoningEffort: 'none', reasoningEffortOptional: false,
    });

    const forwarded: any[] = [];
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'qodercli', reasoningEffort: 'high' },
      cliAdapter: { runnerFramedInput: true },
      pendingQoderEffort: new Map([[sent.requestId, 'none']]),
      pendingQoderConfig: new Set<string>(), pendingQoderDeferred: new Set<string>(),
      isCodexReasoningEffort, isQoderReasoningEffort,
      send: (msg: any) => forwarded.push(msg),
    };
    const handle = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker', scope,
    );
    expect(await handle('effort_result', result)).toBe(true);
    expect(scope.lastInitConfig.reasoningEffort).toBeUndefined();
    expect(scope.lastInitConfig.qoderReasoningEffort).toBe('none');
    expect(forwarded[0]).toMatchObject({ observedReasoningEffort: 'none' });

    r.sendFrame({ type: 'prompt', text: 'after-none-rollback-refusal', turnId: 'after-none-rollback-refusal' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'after-none-rollback-refusal'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'after-none-rollback-refusal')?.payload.content)
      .toBe('reply:after-none-rollback-refusal|model=ultimate|effort=none');
  });

  it('expires worker pending ids on a real daemon timeout and rejects the late result', async () => {
    const { ds, worker } = makeQoderSession('ultimate', 'high');
    const result = await updateQoderEffort(ds, 'low', 5);
    expect(result).toMatchObject({ status: 'error' });
    const cancel = worker.send.mock.calls.map(call => call[0]).find((msg: any) => msg.type === 'qoder_control_cancel');
    expect(cancel).toBeDefined();
    const scope: Record<string, any> = {
      pendingQoderEffort: new Map([[cancel.requestId, 'low']]),
      pendingQoderConfig: new Set([cancel.requestId]),
      pendingQoderDeferred: new Set([cancel.requestId]),
      backend: { write: vi.fn() },
    };
    await loadWorkerMessageHandler('qoder_control_cancel', scope)({ type: 'qoder_control_cancel', requestId: cancel.requestId });
    const [cancelFrame] = scope.backend.write.mock.calls[0];
    expect(JSON.parse(Buffer.from(cancelFrame.split(':').at(-1)!.trim(), 'base64').toString('utf8')))
      .toMatchObject({ type: 'cancel_config', requestId: cancel.requestId });
    expect(scope.pendingQoderEffort.size).toBe(0);
    expect(scope.pendingQoderConfig.size).toBe(0);
    expect(scope.pendingQoderDeferred.size).toBe(0);
  });

  it('does not emit a stale modelpin failure after its worker generation is replaced', async () => {
    const { ds, worker, rootId } = makeQoderSession('ultimate', 'high');
    const replies: string[] = [];
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async (_rootId: string, text: string) => { replies.push(text); },
    };
    let requestId = '';
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_config') return;
      requestId = msg.requestId;
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_config_result', requestId, status: 'future_only', model: 'gmodel_latest', reasoningEffort: 'low',
      }));
    });
    await handleCommand('/modelpin', rootId, {
      messageId: 'stale-generation', senderId: 'ou_owner', content: '/modelpin gmodel_latest low', msgType: 'text',
    } as any, deps, app);
    ds.worker = Object.assign(new EventEmitter(), { killed: false, send: vi.fn() }) as any;
    ds.workerGeneration += 1;
    worker.emit('message', {
      type: 'qoder_config_result', requestId, status: 'invalid', deferredFinal: true, reason: 'stale worker',
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(replies.some(text => text.includes('延迟应用失败'))).toBe(false);
  });

  it('opens a cold ACP for an attached task instead of deadlocking before confirmation', async () => {
    const r = startRunner();
    const { ds, worker, rootId } = makeQoderSession('ultimate', 'high');
    ds.session.cliSessionId = undefined;
    const submitted: string[] = [];
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async () => {},
      submitEffortTask: async (_session: any, message: any, task: string) => {
        submitted.push(task);
        r.sendFrame({ type: 'prompt', text: task, turnId: `turn-${message.messageId}` });
        return true;
      },
    };
    r.h.child.stdout.on('data', () => {
      for (const marker of parseOsc777Markers(r.h.stdout)) {
        if (marker.kind === 'thread') ds.session.cliSessionId = marker.payload.threadId;
        if (marker.kind === 'effort_result' || marker.kind === 'config_result') {
          worker.emit('message', { type: `qoder_${marker.kind}`, ...marker.payload });
        }
      }
    });
    worker.send.mockImplementation((msg: any) => {
      if (msg.type === 'qoder_effort') {
        r.sendFrame({ type: 'effort', requestId: msg.requestId, effort: msg.effort, awaitApply: msg.awaitApply });
      }
    });
    const command = handleCommand('/effort', rootId, {
      messageId: 'cold-bridge-task', senderId: 'ou_owner', content: '/effort low bridge-task', msgType: 'text',
    } as any, deps, app);
    await command;
    expect(submitted).toEqual(['bridge-task']);
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-cold-bridge-task'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-cold-bridge-task')?.payload.content)
      .toBe('reply:bridge-task|model=ultimate|effort=low');
  });

  it('rechecks operate permission after deferred effort applies before submitting the task', async () => {
    const { ds, worker, rootId } = makeQoderSession('ultimate', 'high');
    const submitEffortTask = vi.fn(async () => true);
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async () => {},
      submitEffortTask,
    };
    let requestId = '';
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_effort') return;
      requestId = msg.requestId;
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_effort_result', requestId, status: 'future_only',
      }));
    });
    const command = handleCommand('/effort', rootId, {
      messageId: 'revoke-before-final', senderId: 'ou_owner', content: '/effort low protected-task', msgType: 'text',
    } as any, deps, app);
    await waitFor(() => requestId.length > 0);
    vi.mocked(dispatcher.canOperate).mockReturnValue(false);
    worker.emit('message', {
      type: 'qoder_config_result', requestId, status: 'applied', deferredFinal: true,
      observedModel: 'ultimate', observedReasoningEffort: 'low',
    });
    await command;
    expect(submitEffortTask).not.toHaveBeenCalled();
  });

  it('does not submit an earlier attached task after a newer selection wins', async () => {
    const { ds, worker, rootId } = makeQoderSession('ultimate', 'high');
    const submitted: string[] = [];
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async () => {},
      submitEffortTask: async (_session: any, _message: any, task: string) => { submitted.push(task); return true; },
    };
    const requestIds: string[] = [];
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_effort') return;
      requestIds.push(msg.requestId);
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_effort_result', requestId: msg.requestId, status: 'future_only',
      }));
    });
    const first = handleCommand('/effort', rootId, {
      messageId: 'task-low', senderId: 'ou_owner', content: '/effort low task-low', msgType: 'text',
    } as any, deps, app);
    await waitFor(() => requestIds.length === 1);
    const second = handleCommand('/effort', rootId, {
      messageId: 'task-medium', senderId: 'ou_owner', content: '/effort medium task-medium', msgType: 'text',
    } as any, deps, app);
    await waitFor(() => requestIds.length === 2);
    worker.emit('message', {
      type: 'qoder_config_result', requestId: requestIds[0], status: 'applied', deferredFinal: true,
      observedModel: 'ultimate', observedReasoningEffort: 'low',
    });
    await first;
    expect(submitted).not.toContain('task-low');
    worker.emit('message', {
      type: 'qoder_config_result', requestId: requestIds[1], status: 'applied', deferredFinal: true,
      observedModel: 'ultimate', observedReasoningEffort: 'medium',
    });
    await second;
    expect(submitted).toEqual(['task-medium']);
  });

  it('holds an attached task until deferred effort applies and leaves it unsubmitted on rejection', async () => {
    const { ds, worker, rootId } = makeQoderSession('ultimate', 'high');
    const replies: string[] = [];
    const submitEffortTask = vi.fn(async () => true);
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async (_rootId: string, text: string) => { replies.push(text); },
      submitEffortTask,
    };
    let requestId = '';
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_effort') return;
      requestId = msg.requestId;
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_effort_result', requestId, status: 'future_only',
      }));
    });
    const command = handleCommand('/effort', rootId, {
      messageId: 'deferred-task', senderId: 'ou_owner', content: '/effort high do-the-work', msgType: 'text',
    } as any, deps, app);
    await waitFor(() => requestId.length > 0);
    expect(submitEffortTask).not.toHaveBeenCalled();
    worker.emit('message', {
      type: 'qoder_config_result', requestId, status: 'invalid', deferredFinal: true,
      rollback: 'succeeded', observedModel: 'ultimate', observedReasoningEffort: 'high', reason: 'not supported',
    });
    await command;
    expect(submitEffortTask).not.toHaveBeenCalled();
    expect(replies.some(text => text.includes('附带任务未投递'))).toBe(true);
  });

  it.each([
    { finalStatus: 'applied', shouldSubmit: true },
    { finalStatus: 'superseded', shouldSubmit: false },
  ] as const)('settles an attached task only after deferred $finalStatus', async ({ finalStatus, shouldSubmit }) => {
    const { ds, worker, rootId } = makeQoderSession('ultimate', 'high');
    const replies: string[] = [];
    const submitEffortTask = vi.fn(async () => true);
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async (_rootId: string, text: string) => { replies.push(text); },
      submitEffortTask,
    };
    let requestId = '';
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_effort') return;
      requestId = msg.requestId;
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_effort_result', requestId, status: 'future_only',
      }));
    });
    const command = handleCommand('/effort', rootId, {
      messageId: `deferred-task-${finalStatus}`, senderId: 'ou_owner', content: '/effort high do-the-work', msgType: 'text',
    } as any, deps, app);
    await waitFor(() => requestId.length > 0);
    expect(submitEffortTask).not.toHaveBeenCalled();
    worker.emit('message', {
      type: 'qoder_config_result', requestId, status: finalStatus, deferredFinal: true,
      ...(finalStatus === 'applied'
        ? { observedModel: 'ultimate', observedReasoningEffort: 'high' }
        : { reason: 'superseded by a newer command' }),
    });
    await command;
    expect(submitEffortTask).toHaveBeenCalledTimes(shouldSubmit ? 1 : 0);
    if (!shouldSubmit) expect(replies.some(text => text.includes('附带任务未投递'))).toBe(true);
  });

  it('persists the requested observed effort when native compensation fails', async () => {
    const { ds, worker } = makeQoderSession('ultimate', 'high');
    const pending = updateQoderEffort(ds, 'low', 2000);
    const sent = worker.send.mock.calls[0]?.[0];
    worker.emit('message', {
      type: 'qoder_effort_result', requestId: sent.requestId, status: 'invalid', rollback: 'failed',
      observedModel: 'ultimate', observedReasoningEffort: 'low', reason: 'rollback refused',
    });
    expect(await pending).toMatchObject({ status: 'invalid', rollback: 'failed', observedReasoningEffort: 'low' });
    expect(ds.activeReasoningEffort).toBe('low');
    expect(ds.session.reasoningEffort).toBe('low');
    expect(ds.session.modelPin).toMatchObject({ model: 'ultimate', effort: 'low' });
    expect(store.getSessionFresh(ds.session.sessionId)?.modelPin).toMatchObject({ model: 'ultimate', effort: 'low' });
  });

  it('reconciles daemon effort with observed state after an effort-only rollback', async () => {
    const { ds, worker } = makeQoderSession('ultimate', 'high');
    const pending = updateQoderEffort(ds, 'low', 2000);
    const sent = worker.send.mock.calls[0]?.[0];
    ds.activeReasoningEffort = 'low';
    worker.emit('message', {
      type: 'qoder_effort_result', requestId: sent.requestId, status: 'invalid', rollback: 'succeeded',
      observedModel: 'ultimate', observedReasoningEffort: 'high', reason: 'ambiguous effort commit',
    });
    expect(await pending).toMatchObject({ status: 'invalid', rollback: 'succeeded', observedReasoningEffort: 'high' });
    expect(ds.activeReasoningEffort).toBe('high');
    expect(ds.session.reasoningEffort).toBe('high');
    expect(ds.session.modelPin).toMatchObject({ model: 'ultimate', effort: 'high' });
  });

  it('rejects a late config result whose request is no longer pending', async () => {
    const sent: any[] = [];
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'qodercli', model: 'ultimate', reasoningEffort: 'high' },
      cliAdapter: { runnerFramedInput: true },
      pendingQoderEffort: new Map<string, string>(),
      pendingQoderConfig: new Set<string>(),
      pendingQoderDeferred: new Set<string>(),
      isCodexReasoningEffort,
      send: (msg: any) => sent.push(msg),
    };
    const handle = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker', scope,
    );
    expect(await handle('config_result', {
      requestId: 'stale-after-timeout', status: 'applied', model: 'gmodel_latest', reasoningEffort: 'low',
    })).toBe(false);
    expect(sent).toHaveLength(0);
    expect(scope.lastInitConfig).toMatchObject({ model: 'ultimate', reasoningEffort: 'high' });
  });

  it('returns an explicit error when canonical model pin persistence fails', async () => {
    const { ds, worker } = makeQoderSession('ultimate', 'high');
    const pending = updateQoderConfig(ds, { model: 'dynamic-alias' }, 2000);
    const sent = worker.send.mock.calls[0]?.[0];
    const circular: any = {};
    circular.self = circular;
    ds.session.reviewInjectedCircular = circular;
    worker.emit('message', {
      type: 'qoder_config_result', requestId: sent.requestId, status: 'applied',
      model: 'gmodel_latest', reasoningEffort: 'high',
    });
    expect(await pending).toMatchObject({ status: 'error' });
    expect(store.getSessionFresh(ds.session.sessionId)?.modelPin).toMatchObject({ model: 'ultimate', effort: 'high' });
  });

  it('forwards an explicit startup effort rejection to the user', async () => {
    const sent: any[] = [];
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'qodercli' },
      cliAdapter: { runnerFramedInput: true },
      rejectCodexAppControlMarker: vi.fn(),
      send: (msg: any) => sent.push(msg),
    };
    const handle = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker', scope,
    );
    expect(await handle('effort_rejected', {
      model: 'byok/custom-fast', effort: 'high', reason: 'This model does not support reasoning_effort.',
    })).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'user_notify' });
    expect(sent[0].message).toContain('byok/custom-fast');
    expect(sent[0].message).toContain('high');
  });

  it('surfaces canonical model pin persistence failure at the command layer without restarting', async () => {
    const { ds, worker, rootId } = makeQoderSession('ultimate', 'high');
    const replies: string[] = [];
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async (_rootId: string, text: string) => { replies.push(text); },
    };
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_config') return;
      const circular: any = {};
      circular.self = circular;
      ds.session.reviewInjectedCircular = circular;
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_config_result', requestId: msg.requestId, status: 'applied',
        model: 'gmodel_latest', reasoningEffort: 'high',
      }));
    });
    await handleCommand('/modelpin', rootId, {
      messageId: 'canonical-write-failure', senderId: 'ou_owner', content: '/modelpin dynamic-alias', msgType: 'text',
    } as any, deps, app);
    expect(replies.at(-1)).toContain('写盘失败');
    expect(worker.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'restart' }));
  });

  it('merges reasoningEffortOptional in both directions and into adapter argv', () => {
    const snapshot: any = { model: 'byok/custom-fast', reasoningEffort: 'low', reasoningEffortOptional: true };
    applyWorkerLaunchModel(snapshot, { reasoningEffort: 'low', reasoningEffortOptional: false });
    expect(snapshot.reasoningEffortOptional).toBe(false);
    applyWorkerLaunchModel(snapshot, { reasoningEffort: 'low', reasoningEffortOptional: true });
    expect(snapshot.reasoningEffortOptional).toBe(true);
    const adapter = createQodercliAdapter('/bin/true');
    const common = { sessionId: 's', resume: false, model: 'byok/custom-fast', reasoningEffort: 'low' as const };
    const explicitArgs = adapter.buildArgs({ ...common, reasoningEffortOptional: false });
    const optionalArgs = adapter.buildArgs({ ...common, reasoningEffortOptional: true });
    expect(explicitArgs).not.toContain('--effort-optional');
    expect(optionalArgs).toContain('--effort-optional');
    applyWorkerLaunchModel(snapshot, { reasoningEffort: null, qoderReasoningEffort: 'none', reasoningEffortOptional: false });
    expect(snapshot).toMatchObject({ reasoningEffort: undefined, qoderReasoningEffort: 'none' });
    applyWorkerLaunchModel(snapshot, { qoderReasoningEffort: null });
    expect(snapshot.qoderReasoningEffort).toBeUndefined();
    const qoderOnlyArgs = adapter.buildArgs({ ...common, qoderReasoningEffort: 'none' });
    expect(qoderOnlyArgs[qoderOnlyArgs.indexOf('--effort') + 1]).toBe('none');
  });

  it('uses the Qoder-specific effort line in /help', async () => {
    const { ds, rootId } = makeQoderSession();
    const replies: string[] = [];
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async (_rootId: string, text: string) => { replies.push(text); },
    };
    const { t } = await import('../src/i18n/index.js');
    await handleCommand('/help', rootId, {
      messageId: 'qoder-help', senderId: 'ou_owner', content: '/help', msgType: 'text',
    } as any, deps, app);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain(t('cmd.effort.qoder_usage'));
  });
});

// 评审增量回归：/effort 的 schema cliId 门控必须包含 qodercli。否则路由器把
// `/effort low` 判成 forward/unknown_slash 当普通正文注入，command-handler 里的
// qoder 热切分支在真实飞书入口不可达（直接调 handleCommand 的用例发现不了这层）。
describe('Qoder /effort router registration (review regression)', () => {
  function route(text: string, cliId: string) {
    return classifySlash({
      cliId,
      text,
      context: 'thread',
      phase: {} as any,
      // qodercli 在 NO_RAW_PASSTHROUGH_CLI_IDS 内，resolvePassthroughCommands 对它返回空集。
      passthrough: new Set<string>(),
      coldStartPassthrough: new Set<string>(),
      senderIsBot: false,
      acceptSlashFromBots: true,
    } as any);
  }

  it('routes /effort levels (including Qoder extra levels auto/none/ultracode and multiline payloads) on qodercli', () => {
    for (const text of [
      '/effort auto',
      '/effort none',
      '/effort low',
      '/effort medium',
      '/effort high',
      '/effort xhigh',
      '/effort max',
      '/effort ultracode',
      '/effort auto\ncheck status',
      '/effort none\ncheck status',
      '/effort ultracode\ncheck status',
    ]) {
      const decision = route(text, 'qodercli');
      expect(decision.kind, text).toBe('daemon');
      if (decision.kind === 'daemon') {
        expect(decision.cmd, text).toBe('/effort');
        expect(decision.sessionPolicy, text).toBe('existing_only');
      }
    }
    // Non-qoder CLIs must NOT accept Qoder-only extra levels in multiline payload headers.
    for (const otherCli of ['codex', 'codex-app', 'atomcode'] as const) {
      for (const level of ['auto', 'none', 'ultracode'] as const) {
        expect(route(`/effort ${level}\ncheck status`, otherCli)).toEqual({ kind: 'forward', reason: 'discussion' });
      }
    }
  });

  it('keeps /effort on codex/atomcode and the global /modelpin command on qodercli', () => {
    expect(route('/effort high', 'codex')).toMatchObject({ kind: 'daemon', cmd: '/effort' });
    expect(route('/effort high', 'atomcode')).toMatchObject({ kind: 'daemon', cmd: '/effort' });
    expect(route('/modelpin GLM-5.4', 'qodercli')).toMatchObject({ kind: 'daemon', cmd: '/modelpin' });
  });

  it('still forwards an unregistered /qoder-* token as unknown_slash', () => {
    expect(route('/qoder-xyz', 'qodercli')).toMatchObject({ kind: 'forward', reason: 'unknown_slash' });
  });
});
