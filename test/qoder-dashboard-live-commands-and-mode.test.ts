import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { __resetSessionUsageCachesForTest } from '../src/core/cost-calculator.js';
import { composeRowFromActive } from '../src/core/dashboard-rows.js';
import { dashboardEventBus, type DashboardEvent } from '../src/core/dashboard-events.js';
import {
  QODER_LIVE_MAX_AVAILABLE_COMMANDS,
  QODER_LIVE_MAX_AVAILABLE_COMMANDS_JSON_BYTES,
  QODER_LIVE_MAX_COMMAND_DESCRIPTION_CHARS,
  QODER_LIVE_MAX_COMMAND_INPUT_HINT_CHARS,
  QODER_LIVE_MAX_COMMAND_NAME_CHARS,
  QODER_LIVE_MAX_RUNTIME_MODE_CHARS,
  boundQoderAvailableCommands,
  sanitizeQoderRuntimeMode,
  validateQoderAvailableCommandsPayload,
} from '../src/services/qoder-live-notifications.js';
import { isNativeReasoningEffort, isNativeReasoningEffortForCli } from '../src/services/native-reasoning-observation.js';
import { isQoderReasoningEffort } from '../src/services/qoder-models.js';
import { RunnerControlDecoder } from '../src/adapters/cli/runner-control-channel.js';
import { Aggregator } from '../src/dashboard/aggregator.js';
import {
  projectSessionEventForAudience,
  projectSessionsForAudience,
} from '../src/dashboard/public-redact.js';
import { Store } from '../src/dashboard/web/store.js';
import {
  SessionDetailsDrawer,
  SessionsTableBase,
} from '../src/dashboard/web/sessions-page.js';
import {
  QoderAvailableCommandsPanel,
  RuntimeModeBadge,
} from '../src/dashboard/web/session-qoder-metadata.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';

const FAKE_QODER_COMMANDS_AND_MODE_ACP = `
import { createInterface } from 'node:readline';

const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
};

let sessionId = 'qoder-cmd-mode-sess-1';
let mode = 'default';
let model = 'qoder-pro';
let effort = 'medium';

const MODES = [
  { id: 'default', name: 'Default' },
  { id: 'acceptEdits', name: 'Accept Edits' },
  { id: 'auto', name: 'Auto' },
  { id: 'dontAsk', name: 'Dont Ask' },
  { id: 'yolo', name: 'YOLO' },
];

function configOptions() {
  return [
    { id: 'model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'qoder-pro', name: 'Qoder Pro' }] },
    { id: 'mode', category: 'mode', type: 'select', currentValue: mode, options: MODES.map(m => ({ value: m.id, name: m.name })) },
    { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: effort, options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
  ];
}

function envelope() {
  return {
    sessionId,
    modes: { currentModeId: mode, availableModes: MODES },
    models: { currentModelId: model, availableModels: [{ modelId: model, name: 'Qoder Pro' }] },
    configOptions: configOptions(),
  };
}

function emitUpdate(update) {
  send({ method: 'session/update', params: { sessionId, update } });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;

  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'qoder-cli', version: '1.1.104' },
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
    // Emit initial available_commands_update with duplicates, hints, and control chars
    emitUpdate({
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'review', description: 'Review current diff\\nwith checks', input: { hint: '[branch]\\x07' } },
        { name: 'review', description: 'Duplicate should be deduped' },
        { name: 'compact', description: 'Compact conversation history' },
        { name: 'init', description: 'Initialize project instructions', input: { hint: '<path>' } },
      ],
    });
    return;
  }
  if (method === 'session/set_mode') {
    mode = params.modeId;
    send({ id, result: envelope() });
    return;
  }
  if (method === 'session/set_model') {
    model = params.modelId;
    send({ id, result: envelope() });
    return;
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'reasoning_effort') effort = params.value;
    send({ id, result: { configOptions: configOptions() } });
    return;
  }
  if (method === 'session/close') {
    send({ id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    const text = (params.prompt || []).filter(b => b.type === 'text').map(b => b.text).join('\\n');
    if (text === 'switch-mode-and-dup-cmds') {
      // Duplicate commands should NOT re-emit marker
      emitUpdate({
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'review', description: 'Review current diff with checks', input: { hint: '[branch]' } },
          { name: 'compact', description: 'Compact conversation history' },
          { name: 'init', description: 'Initialize project instructions', input: { hint: '<path>' } },
        ],
      });
      // Mode-only update without model/effort change must emit a new runtime marker
      mode = 'acceptEdits';
      emitUpdate({ sessionUpdate: 'current_mode_update', currentModeId: 'acceptEdits' });
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mode-switched' } });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text === 'clear-commands') {
      emitUpdate({ sessionUpdate: 'available_commands_update', availableCommands: [] });
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'commands-cleared' } });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }
    emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'echo:' + text } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
`;

interface ParsedMarker {
  kind: string;
  payload: Record<string, unknown>;
}

function makeFakeExecutable(dir: string, source: string): string {
  const jsPath = join(dir, 'fake-qoder-cmd-mode.mjs');
  const binPath = join(dir, 'fake-qoder-cmd-mode');
  writeFileSync(jsPath, source);
  const prefix = tsRunnerPrefix();
  const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  writeFileSync(binPath, `#!/bin/sh\nexec ${[prefix.command, jsPath].map(quote).join(' ')} "$@"\n`);
  chmodSync(binPath, 0o755);
  return binPath;
}

function encodeFrame(payload: unknown): string {
  return `::botmux-qodercli:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}\n`;
}

class RunnerHarness {
  readonly markers: ParsedMarker[] = [];
  readonly decoder = new RunnerControlDecoder();
  stderr = '';

  constructor(readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.on('data', chunk => {
      this.decoder.push(chunk.toString('utf8'), true, body => {
        const idx = body.indexOf(':');
        if (idx <= 0) return;
        const kind = body.slice(0, idx);
        const raw = Buffer.from(body.slice(idx + 1), 'base64').toString('utf8');
        this.markers.push({ kind, payload: JSON.parse(raw) });
      });
    });
    child.stderr.on('data', chunk => {
      this.stderr += chunk.toString('utf8');
    });
  }

  sendTurn(text: string, turnId: string): void {
    this.child.stdin.write(encodeFrame({ type: 'prompt', text, turnId }));
  }

  async waitForMarker(predicate: (m: ParsedMarker) => boolean, timeoutMs = 10_000): Promise<ParsedMarker> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = this.markers.find(predicate);
      if (found) return found;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for marker; seen=${JSON.stringify(this.markers.map(m => m.kind))}; stderr=${this.stderr}`);
  }

  async close(): Promise<void> {
    if (this.child.exitCode !== null) return;
    this.child.stdin.end();
    await new Promise<void>(resolveClose => {
      const timer = setTimeout(() => {
        this.child.kill('SIGKILL');
        resolveClose();
      }, 3_000);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolveClose();
      });
    });
  }
}

function renderTable(rows: Array<Record<string, unknown>>): string {
  return renderToStaticMarkup(createElement(SessionsTableBase, {
    rows,
    limit: 50,
    onShowMore: () => {},
    selected: new Set<string>(),
    hidden: false,
    sortKey: 'lastMessageAt',
    sortDir: 'desc',
    selectAllChecked: false,
    selectAllIndeterminate: false,
    selectAllDisabled: false,
    hiddenColumns: new Set<string>(),
    onToggleColumn: () => {},
    onResetColumns: () => {},
    onOpen: () => {},
    onSelect: () => {},
    onSelectAll: () => {},
    onSort: () => {},
  }));
}

function renderDrawer(row: Record<string, unknown>): string {
  const noop = () => {};
  const noopAsync = async () => false;
  return renderToStaticMarkup(createElement(SessionDetailsDrawer, {
    row,
    onClose: noop,
    locateSession: noopAsync,
    openHistory: noop,
    resumeSession: noopAsync,
    restartSession: noopAsync,
    closeSession: noopAsync,
    setSessionLocked: noopAsync,
    startSession: noopAsync,
    onTakeover: noop,
    onOpenTerminal: noop,
  }));
}

describe('Qoder ACP available_commands & runtime mode — pure sanitization and bounds', () => {
  it('sanitizes runtimeMode strictly (trim, <= 64 chars, no control chars)', () => {
    expect(sanitizeQoderRuntimeMode('  yolo  ')).toBe('yolo');
    expect(sanitizeQoderRuntimeMode('acceptEdits')).toBe('acceptEdits');
    expect(sanitizeQoderRuntimeMode('a'.repeat(QODER_LIVE_MAX_RUNTIME_MODE_CHARS))).toBe(
      'a'.repeat(QODER_LIVE_MAX_RUNTIME_MODE_CHARS),
    );
    expect(sanitizeQoderRuntimeMode('a'.repeat(QODER_LIVE_MAX_RUNTIME_MODE_CHARS + 1))).toBeUndefined();
    expect(sanitizeQoderRuntimeMode('   ')).toBeUndefined();
    expect(sanitizeQoderRuntimeMode('yolo\x00evil')).toBeUndefined();
    expect(sanitizeQoderRuntimeMode('yolo\nmode')).toBeUndefined();
    expect(sanitizeQoderRuntimeMode('yolo\x1b[31m')).toBeUndefined();
    expect(sanitizeQoderRuntimeMode(42)).toBeUndefined();
    expect(sanitizeQoderRuntimeMode(null)).toBeUndefined();
  });

  it('bounds available_commands by count (<= 256), JSON bytes (<= 64 KiB), field lengths, control chars, and dedup', () => {
    // Non-array returns undefined (never wipes existing state)
    expect(boundQoderAvailableCommands(null)).toBeUndefined();
    expect(boundQoderAvailableCommands('review')).toBeUndefined();
    expect(boundQoderAvailableCommands({})).toBeUndefined();

    // Empty array preserves explicit clear semantics
    expect(boundQoderAvailableCommands([])).toEqual([]);

    // Strips control chars, trims, truncates long fields, dedupes by name, supports input.hint
    const cleaned = boundQoderAvailableCommands([
      {
        name: '  review\x07 ',
        description: 'Line1\nLine2\x1b[31m ' + 'd'.repeat(600),
        input: { hint: 'arg\t\x00' + 'h'.repeat(300) },
      },
      { name: 'review', description: 'duplicate ignored' },
      { name: '   ', description: 'blank ignored' },
      null,
      { name: 'n'.repeat(300), description: 'ok', inputHint: 'hint' },
    ]);
    expect(cleaned).toHaveLength(2);
    expect(cleaned![0].name).toBe('review');
    expect(cleaned![0].description!.length).toBe(QODER_LIVE_MAX_COMMAND_DESCRIPTION_CHARS);
    expect(cleaned![0].description).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(cleaned![0].inputHint!.length).toBe(QODER_LIVE_MAX_COMMAND_INPUT_HINT_CHARS);
    expect(cleaned![0].inputHint).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(cleaned![1].name.length).toBe(QODER_LIVE_MAX_COMMAND_NAME_CHARS);

    // Count cap <= 256
    const many = Array.from({ length: 300 }, (_, i) => ({ name: `cmd-${i}`, description: 'short' }));
    const boundedCount = boundQoderAvailableCommands(many)!;
    expect(boundedCount.length).toBe(QODER_LIVE_MAX_AVAILABLE_COMMANDS);

    // JSON byte budget <= 64 KiB
    const heavy = Array.from({ length: 256 }, (_, i) => ({
      name: `heavy-${i}-${'x'.repeat(100)}`,
      description: 'y'.repeat(512),
      inputHint: 'z'.repeat(256),
    }));
    const boundedBytes = boundQoderAvailableCommands(heavy)!;
    expect(boundedBytes.length).toBeGreaterThan(0);
    expect(boundedBytes.length).toBeLessThan(256);
    expect(Buffer.byteLength(JSON.stringify(boundedBytes), 'utf8')).toBeLessThanOrEqual(
      QODER_LIVE_MAX_AVAILABLE_COMMANDS_JSON_BYTES,
    );
  });

  it('validateQoderAvailableCommandsPayload rejects malformed, oversized, control-char, and duplicate payloads fail-closed', () => {
    expect(validateQoderAvailableCommandsPayload([])).toEqual([]);
    expect(validateQoderAvailableCommandsPayload([
      { name: 'review', description: 'Review PR', inputHint: '[base]' },
    ])).toEqual([{ name: 'review', description: 'Review PR', inputHint: '[base]' }]);

    expect(validateQoderAvailableCommandsPayload('not-array')).toBeUndefined();
    expect(validateQoderAvailableCommandsPayload([{ name: '' }])).toBeUndefined();
    expect(validateQoderAvailableCommandsPayload([{ name: 'bad\x07cmd' }])).toBeUndefined();
    expect(validateQoderAvailableCommandsPayload([{ name: 'a'.repeat(257) }])).toBeUndefined();
    expect(validateQoderAvailableCommandsPayload([{ name: 'ok', description: 'bad\nline' }])).toBeUndefined();
    expect(validateQoderAvailableCommandsPayload([{ name: 'ok', description: 'd'.repeat(513) }])).toBeUndefined();
    expect(validateQoderAvailableCommandsPayload([{ name: 'ok', inputHint: 'h'.repeat(257) }])).toBeUndefined();
    expect(validateQoderAvailableCommandsPayload([{ name: 'dup' }, { name: 'dup' }])).toBeUndefined();
    expect(
      validateQoderAvailableCommandsPayload(Array.from({ length: 257 }, (_, i) => ({ name: `c${i}` }))),
    ).toBeUndefined();

    // Oversized JSON (> 64 KiB) rejected fail-closed even when count <= 256
    const overBudget = Array.from({ length: 120 }, (_, i) => ({
      name: `c-${i}-${'a'.repeat(100)}`,
      description: 'b'.repeat(512),
      inputHint: 'c'.repeat(256),
    }));
    expect(Buffer.byteLength(JSON.stringify(overBudget), 'utf8')).toBeGreaterThan(
      QODER_LIVE_MAX_AVAILABLE_COMMANDS_JSON_BYTES,
    );
    expect(validateQoderAvailableCommandsPayload(overBudget)).toBeUndefined();
  });
});

describe('qoder-runner -> worker -> worker-pool -> Dashboard SSE -> Store -> Web UI pipeline', () => {
  let root: string;
  let workDir: string;
  let qoderConfigDir: string;
  let prevQoderConfigDir: string | undefined;
  let harness: RunnerHarness | undefined;

  beforeEach(() => {
    prevQoderConfigDir = process.env.QODER_CONFIG_DIR;
    root = mkdtempSync(join(tmpdir(), 'botmux-qoder-dashboard-live-'));
    workDir = join(root, 'workspace');
    qoderConfigDir = join(root, 'qoder-cfg');
    mkdirSync(workDir, { recursive: true });
    mkdirSync(qoderConfigDir, { recursive: true });
    process.env.QODER_CONFIG_DIR = qoderConfigDir;
    __resetSessionUsageCachesForTest();
    __testOnly_resetBotRegistry();
    registerBot({
      larkAppId: 'cli_qoder_dash_meta',
      larkAppSecret: '',
      apiOnly: true,
      cliId: 'qodercli',
      allowedUsers: [],
    });
  });

  afterEach(async () => {
    if (harness) {
      await harness.close();
      harness = undefined;
    }
    if (prevQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
    else process.env.QODER_CONFIG_DIR = prevQoderConfigDir;
    __resetSessionUsageCachesForTest();
    __testOnly_resetBotRegistry();
    rmSync(root, { recursive: true, force: true });
  });

  function createWorkerScope() {
    const sent: any[] = [];
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'qodercli', cliSessionId: 'qoder-cmd-mode-sess-1' },
      cliAdapter: { runnerFramedInput: true },
      isNativeReasoningEffort,
      isNativeReasoningEffortForCli,
      isQoderReasoningEffort,
      traexAutoModelRuntimeEligible: () => false,
      traexAutoModelSwitching: false,
      traexAutoModelController: undefined,
      deliveredPluginSkillCatalogFingerprint: undefined,
      activeRuntimePublished: false,
      publishedActiveRuntime: {},
      publishedActiveRuntimeSeeded: false,
      publishedAutoModelVariant: undefined,
      publishedAutoModelStateKey: undefined,
      send: (msg: any) => sent.push(msg),
    };
    scope.publishActiveRuntime = loadWorkerFunction('publishActiveRuntime', scope);
    const handle = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker',
      scope,
    );
    return { scope, sent, handle };
  }

  function makeDs(overrides: Record<string, unknown> = {}) {
    const { session: sessionOverrides, ...restOverrides } = overrides;
    const worker = { killed: false, pid: 7777 } as any;
    const ds: any = {
      worker,
      workerGeneration: 1,
      workerReady: true,
      larkAppId: 'cli_qoder_dash_meta',
      chatId: 'oc_qoder_dash_chat',
      chatType: 'group',
      scope: 'thread',
      workingDir: workDir,
      lastScreenStatus: 'working',
      spawnedAt: Date.now(),
      lastMessageAt: Date.now(),
      ...restOverrides,
      session: {
        sessionId: 'sess-qoder-dash-1',
        larkAppId: 'cli_qoder_dash_meta',
        chatId: 'oc_qoder_dash_chat',
        rootMessageId: 'om_root_dash_1',
        cliId: 'qodercli',
        cliSessionId: 'qoder-cmd-mode-sess-1',
        workerGeneration: 1,
        status: 'active',
        workingDir: workDir,
        title: 'Qoder Live Metadata Session',
        titleSource: 'initial',
        createdAt: new Date().toISOString(),
        lastMessageAt: new Date().toISOString(),
        ...(sessionOverrides as Record<string, unknown> | undefined),
      },
    };
    return { ds, worker };
  }

  let sharedPoolScope: Record<string, any> | undefined;
  let sharedPoolHandler: ((msg: any) => unknown) | undefined;

  function createPoolHandler(ds: any, worker: any, extraScope: Record<string, unknown> = {}) {
    const updatedSessions: any[] = [];
    const nextScope: Record<string, any> = {
      ds,
      worker,
      workerGeneration: ds.workerGeneration,
      effectiveCliId: 'qodercli',
      t: 'test',
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
      sessionStore: { updateSession: (s: any) => updatedSessions.push({ ...s }) },
      scheduleActiveRuntimePatch: vi.fn(() => true),
      scheduleStreamingCardTitlePatch: vi.fn(() => true),
      isLocalCliOpenReady: () => false,
      sharedResumeImportReceiptAuthorized: () => false,
      isSharedAdoptSession: () => false,
      clearSharedResumeImportIntent: () => undefined,
      restoreSharedResumeImportIntent: () => undefined,
      noteProjectAssociationChanged: () => undefined,
      recordOwnershipForDaemonSession: () => undefined,
      syncAntigravityGroupTitle: () => undefined,
      managedAuxUiSuppressed: () => false,
      scheduleLocalCliOpenReadinessPatch: () => undefined,
      ...extraScope,
    };
    if (!sharedPoolScope || !sharedPoolHandler) {
      sharedPoolScope = { ...nextScope };
      sharedPoolHandler = loadWorkerPoolMessageHandlers(
        ['active_runtime', 'qoder_available_commands', 'cli_session_id'],
        sharedPoolScope,
      );
    } else {
      Object.assign(sharedPoolScope, nextScope);
    }
    const handle = (msg: any) => {
      Object.assign(sharedPoolScope!, nextScope);
      return sharedPoolHandler!(msg);
    };
    return { handle, updatedSessions, scope: nextScope };
  }

  it('flows real qoder-runner markers through worker -> worker-pool -> composeRowFromActive -> Aggregator/Store -> SessionsTableBase & SessionDetailsDrawer', async () => {
    const fakeBin = makeFakeExecutable(root, FAKE_QODER_COMMANDS_AND_MODE_ACP);
    const child = spawnTsScript(resolve('src/qoder-runner.ts'), [
      '--qoder-bin', fakeBin,
      '--config-dir', qoderConfigDir,
      '--cwd', workDir,
      '--permission-mode', 'yolo',
      '--idle-timeout-ms', '60000',
    ], {
      env: { ...process.env, QODER_CONFIG_DIR: qoderConfigDir },
    });
    harness = new RunnerHarness(child);

    // Turn 1: initial open emits thread, runtime (with mode=yolo), available_commands (deduped & sanitized),
    // then mid-turn current_mode_update switches ONLY mode to acceptEdits (duplicate commands deduped).
    harness.sendTurn('switch-mode-and-dup-cmds', 'turn-1');
    await harness.waitForMarker(m => m.kind === 'final' && m.payload.turnId === 'turn-1');

    const runtimeMarkers1 = harness.markers.filter(m => m.kind === 'runtime');
    const cmdMarkers1 = harness.markers.filter(m => m.kind === 'available_commands');
    expect(runtimeMarkers1.map(m => m.payload.mode)).toEqual(['yolo', 'acceptEdits']);
    expect(cmdMarkers1).toHaveLength(1);
    expect(cmdMarkers1[0].payload).toEqual({
      threadId: 'qoder-cmd-mode-sess-1',
      commands: [
        { name: 'review', description: 'Review current diff with checks', inputHint: '[branch]' },
        { name: 'compact', description: 'Compact conversation history' },
        { name: 'init', description: 'Initialize project instructions', inputHint: '<path>' },
      ],
    });

    // Feed real runner markers through real worker.ts -> real worker-pool.ts -> real Dashboard SSE/Aggregator/Store/UI
    const { sent, handle: handleWorkerMarker } = createWorkerScope();
    const { ds, worker } = makeDs();
    const { handle: handlePoolMsg } = createPoolHandler(ds, worker);
    const sseEvents: DashboardEvent[] = [];
    const unsub = dashboardEventBus.subscribe(evt => sseEvents.push(evt));

    const agg = new Aggregator();
    const store = new Store();
    const initialRow = composeRowFromActive(ds, { includeTokenUsage: false, includeTranscriptTodos: false });
    agg.hydrateSessions(ds.larkAppId, [initialRow as any]);
    store.replaceSessionsSnapshot([initialRow as any]);

    try {
      for (const marker of harness.markers) {
        if (marker.kind === 'runtime' || marker.kind === 'available_commands') {
          expect(await handleWorkerMarker(marker.kind, marker.payload)).toBe(true);
        }
      }

      // Worker forwarded runtime(yolo), available_commands, and runtime(acceptEdits)
      const activeRuntimeIpcs = sent.filter(m => m.type === 'active_runtime');
      const cmdIpcs = sent.filter(m => m.type === 'qoder_available_commands');
      expect(activeRuntimeIpcs.map(m => m.mode)).toEqual(['yolo', 'acceptEdits']);
      expect(cmdIpcs).toHaveLength(1);

      for (const ipc of sent) {
        handlePoolMsg(ipc);
      }

      // Verify composeRowFromActive projects BOTH runtimeMode and qoderAvailableCommands
      const composed = composeRowFromActive(ds, { includeTokenUsage: false, includeTranscriptTodos: false });
      expect(composed.runtimeMode).toBe('acceptEdits');
      expect(composed.qoderAvailableCommands).toEqual([
        { name: 'review', description: 'Review current diff with checks', inputHint: '[branch]' },
        { name: 'compact', description: 'Compact conversation history' },
        { name: 'init', description: 'Initialize project instructions', inputHint: '<path>' },
      ]);

      // Verify live SSE patches emitted for runtimeMode transitions + availableCommands
      const modePatches = sseEvents.filter(e => e.type === 'session.update' && 'runtimeMode' in e.body.patch);
      const cmdPatches = sseEvents.filter(e => e.type === 'session.update' && 'qoderAvailableCommands' in e.body.patch);
      expect(modePatches.map(e => e.type === 'session.update' ? e.body.patch.runtimeMode : null)).toEqual(['yolo', 'acceptEdits']);
      expect(cmdPatches).toHaveLength(1);

      // Apply live SSE patches to Aggregator AND Browser Store
      for (const ev of sseEvents) {
        agg.applyEvent(ds.larkAppId, ev);
        if (ev.type === 'session.update') store.applySse(ev.type, ev.body);
      }

      const aggRow = agg.getSession(ds.session.sessionId)!;
      const storeRow = store.sessions.get(ds.session.sessionId)!;
      expect(aggRow.runtimeMode).toBe('acceptEdits');
      expect(aggRow.qoderAvailableCommands).toHaveLength(3);
      expect(storeRow.runtimeMode).toBe('acceptEdits');
      expect(storeRow.qoderAvailableCommands).toHaveLength(3);

      // Verify public-redact allows management & workbench while redacting anonymous public viewers
      const mgmtRows = projectSessionsForAudience([composed], 'management') as any[];
      const wbRows = projectSessionsForAudience([composed], 'workbench') as any[];
      const anonRows = projectSessionsForAudience([composed], 'anonymous') as any[];
      expect(mgmtRows[0].runtimeMode).toBe('acceptEdits');
      expect(mgmtRows[0].qoderAvailableCommands).toHaveLength(3);
      expect(wbRows[0].runtimeMode).toBe('acceptEdits');
      expect(wbRows[0].qoderAvailableCommands).toHaveLength(3);
      expect(anonRows[0].runtimeMode).toBeUndefined();
      expect(anonRows[0].qoderAvailableCommands).toBeUndefined();
      const anonPatch = projectSessionEventForAudience(
        'session.update',
        { sessionId: ds.session.sessionId, patch: { runtimeMode: 'acceptEdits', qoderAvailableCommands: [] } },
        'anonymous',
      ) as any;
      expect(anonPatch.patch.runtimeMode).toBeUndefined();
      expect(anonPatch.patch.qoderAvailableCommands).toBeUndefined();

      // Render REAL Dashboard Web UI (SessionsTableBase + SessionDetailsDrawer) from live Store row!
      const tableHtml = renderTable([storeRow]);
      expect(tableHtml).toContain('data-runtime-mode="acceptEdits"');
      expect(tableHtml).toContain('session-runtime-mode-badge');

      const drawerHtml = renderDrawer(storeRow);
      expect(drawerHtml).toContain('data-runtime-mode="acceptEdits"');
      expect(drawerHtml).toContain('data-qoder-commands=""');
      expect(drawerHtml).toContain('data-qoder-commands-count="">3<');
      expect(drawerHtml).toContain('/review');
      expect(drawerHtml).toContain('Review current diff with checks');
      expect(drawerHtml).toContain('[branch]');
      expect(drawerHtml).toContain('/compact');
      expect(drawerHtml).toContain('/init');
      expect(drawerHtml).toContain('&lt;path&gt;');

      // Turn 2: explicit empty commands replacement (`[]`) flows all the way to Store & Drawer UI
      const markerStartIdx = harness.markers.length;
      const sentStartIdx = sent.length;
      const sseStartIdx = sseEvents.length;
      harness.sendTurn('clear-commands', 'turn-2');
      await harness.waitForMarker(m => m.kind === 'final' && m.payload.turnId === 'turn-2');

      for (const marker of harness.markers.slice(markerStartIdx)) {
        if (marker.kind === 'runtime' || marker.kind === 'available_commands') {
          expect(await handleWorkerMarker(marker.kind, marker.payload)).toBe(true);
        }
      }
      for (const ipc of sent.slice(sentStartIdx)) handlePoolMsg(ipc);
      for (const ev of sseEvents.slice(sseStartIdx)) {
        agg.applyEvent(ds.larkAppId, ev);
        if (ev.type === 'session.update') store.applySse(ev.type, ev.body);
      }

      expect(ds.qoderAvailableCommands).toEqual([]);
      expect(store.sessions.get(ds.session.sessionId)!.qoderAvailableCommands).toEqual([]);
      const emptyDrawerHtml = renderDrawer(store.sessions.get(ds.session.sessionId)!);
      expect(emptyDrawerHtml).toContain('data-qoder-commands-count="">0<');
      expect(emptyDrawerHtml).toContain('data-qoder-commands-empty=""');

      // Episode rotation (`cli_session_id` change) clears runtimeMode & qoderAvailableCommands via explicit null SSE patch
      const rotSseIdx = sseEvents.length;
      handlePoolMsg({ type: 'cli_session_id', cliSessionId: 'qoder-cmd-mode-sess-2' });
      expect(ds.activeRuntimeMode).toBeUndefined();
      expect(ds.qoderAvailableCommands).toBeUndefined();
      const rotRow = composeRowFromActive(ds, { includeTokenUsage: false, includeTranscriptTodos: false });
      expect(rotRow.runtimeMode).toBeUndefined();
      expect(rotRow.qoderAvailableCommands).toBeUndefined();

      const rotEvents = sseEvents.slice(rotSseIdx);
      expect(rotEvents).toContainEqual({
        type: 'session.update',
        body: {
          sessionId: ds.session.sessionId,
          patch: { runtimeMode: null, qoderAvailableCommands: null },
        },
      });
      for (const ev of rotEvents) {
        agg.applyEvent(ds.larkAppId, ev);
        if (ev.type === 'session.update') store.applySse(ev.type, ev.body);
      }
      expect(agg.getSession(ds.session.sessionId)!.runtimeMode).toBeUndefined();
      expect(agg.getSession(ds.session.sessionId)!.qoderAvailableCommands).toBeUndefined();
      expect(store.sessions.get(ds.session.sessionId)!.runtimeMode).toBeUndefined();
      expect(store.sessions.get(ds.session.sessionId)!.qoderAvailableCommands).toBeUndefined();

      const clearedTableHtml = renderTable([store.sessions.get(ds.session.sessionId)!]);
      const clearedDrawerHtml = renderDrawer(store.sessions.get(ds.session.sessionId)!);
      expect(clearedTableHtml).not.toContain('data-runtime-mode=');
      expect(clearedDrawerHtml).not.toContain('data-runtime-mode=');
      expect(clearedDrawerHtml).not.toContain('data-qoder-commands=');
    } finally {
      unsub();
    }
  }, 20_000);

  it('fences worker & worker-pool fail-closed against malformed payloads, mismatched session IDs, non-qoder CLIs, and stale generations', async () => {
    const { sent, handle: handleWorkerMarker } = createWorkerScope();

    // Malformed runtime.mode fails closed in worker
    expect(await handleWorkerMarker('runtime', { threadId: 'qoder-cmd-mode-sess-1', mode: 'yolo\x00' })).toBe(false);
    expect(await handleWorkerMarker('runtime', { threadId: 'qoder-cmd-mode-sess-1', mode: 'm'.repeat(65) })).toBe(false);
    expect(await handleWorkerMarker('runtime', { threadId: 'qoder-cmd-mode-sess-1', mode: '   ' })).toBe(false);
    expect(await handleWorkerMarker('runtime', { threadId: 'wrong-sid', mode: 'yolo' })).toBe(false);

    // Malformed / oversized / unfenced available_commands fail closed in worker
    expect(await handleWorkerMarker('available_commands', { threadId: 'wrong-sid', commands: [] })).toBe(false);
    expect(await handleWorkerMarker('available_commands', { threadId: 'qoder-cmd-mode-sess-1', commands: 'bad' })).toBe(false);
    expect(await handleWorkerMarker('available_commands', {
      threadId: 'qoder-cmd-mode-sess-1',
      commands: [{ name: 'bad\x07name' }],
    })).toBe(false);
    expect(await handleWorkerMarker('available_commands', {
      threadId: 'qoder-cmd-mode-sess-1',
      commands: Array.from({ length: 257 }, (_, i) => ({ name: `c-${i}` })),
    })).toBe(false);
    expect(sent).toHaveLength(0);

    // WorkerPool triple fencing: generation, cliId, nativeSessionId
    const { ds, worker } = makeDs();
    const events: DashboardEvent[] = [];
    const unsub = dashboardEventBus.subscribe(evt => events.push(evt));
    try {
      const staleGen = createPoolHandler(ds, worker, { workerGeneration: 99 });
      staleGen.handle({ type: 'active_runtime', model: 'qoder-pro', reasoningEffort: null, mode: 'yolo' });
      staleGen.handle({
        type: 'qoder_available_commands',
        nativeSessionId: 'qoder-cmd-mode-sess-1',
        commands: [{ name: 'review' }],
      });
      expect(ds.activeRuntimeMode).toBeUndefined();
      expect(ds.qoderAvailableCommands).toBeUndefined();

      const nonQoder = createPoolHandler(ds, worker, { effectiveCliId: 'codex' });
      nonQoder.handle({ type: 'active_runtime', model: 'gpt-5', reasoningEffort: null, mode: 'yolo' });
      nonQoder.handle({
        type: 'qoder_available_commands',
        nativeSessionId: 'qoder-cmd-mode-sess-1',
        commands: [{ name: 'review' }],
      });
      expect(ds.activeRuntimeMode).toBeUndefined();
      expect(ds.qoderAvailableCommands).toBeUndefined();

      const validPool = createPoolHandler(ds, worker);
      validPool.handle({
        type: 'qoder_available_commands',
        nativeSessionId: 'other-session-id',
        commands: [{ name: 'review' }],
      });
      expect(ds.qoderAvailableCommands).toBeUndefined();
      expect(events).toHaveLength(0);
    } finally {
      unsub();
    }
  });

  it('rejects the Qoder-only runtime mode field on non-Qoder ACP CLIs at the worker boundary', async () => {
    // The worker-side `mode` field is Qoder-only (it feeds RuntimeModeBadge).
    // A well-formed runtime marker for another framed ACP CLI (atomcode) that
    // nevertheless carries `mode` must fail closed and forward nothing; the
    // same marker without `mode` is accepted as a normal model/effort runtime.
    const { scope, sent, handle: handleWorkerMarker } = createWorkerScope();
    scope.lastInitConfig = { cliId: 'atomcode', cliSessionId: 'qoder-cmd-mode-sess-1' };

    expect(await handleWorkerMarker('runtime', {
      threadId: 'qoder-cmd-mode-sess-1',
      model: 'atomcode-pro',
      mode: 'yolo',
    })).toBe(false);
    expect(sent).toHaveLength(0);

    expect(await handleWorkerMarker('runtime', {
      threadId: 'qoder-cmd-mode-sess-1',
      model: 'atomcode-pro',
    })).toBe(true);
    const runtimeIpcs = sent.filter(m => m.type === 'active_runtime');
    expect(runtimeIpcs).toHaveLength(1);
    expect(runtimeIpcs[0].model).toBe('atomcode-pro');
    expect(runtimeIpcs[0].mode).toBeUndefined();
  });

  it('renders mode badge tones and hides Qoder panels on closed or non-Qoder sessions', () => {
    const yoloHtml = renderToStaticMarkup(createElement(RuntimeModeBadge, {
      row: { status: 'working', cliId: 'qodercli', runtimeMode: 'yolo' },
    }));
    expect(yoloHtml).toContain('data-runtime-mode="yolo"');
    expect(yoloHtml).toContain('data-runtime-mode-tone="yolo"');

    const closedHtml = renderToStaticMarkup(createElement(RuntimeModeBadge, {
      row: { status: 'closed', cliId: 'qodercli', runtimeMode: 'yolo' },
    }));
    expect(closedHtml).toBe('');

    const nonQoderPanel = renderToStaticMarkup(createElement(QoderAvailableCommandsPanel, {
      row: { status: 'working', cliId: 'claude-code', qoderAvailableCommands: [{ name: 'review' }] },
    }));
    expect(nonQoderPanel).toBe('');
  });
});
