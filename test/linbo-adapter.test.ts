import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { config } from '../src/config.js';
import { createSession, getSession, init as initSessionStore, updateSession } from '../src/services/session-store.js';
import { createLinboAdapter, toLinboModelCapabilities } from '../src/adapters/cli/linbo.js';
import { CLI_DISPLAY_NAMES } from '../src/adapters/cli/display-names.js';
import { createCliAdapterSync, rawCliExecutable, resolveCliName } from '../src/adapters/cli/registry.js';
import { backendCliCompatibilityError } from '../src/adapters/backend/capabilities.js';
import { CLI_ID_CHOICES, resolveCliId } from '../src/setup/bot-config-editor.js';
import { botAcceptsLaunchModel } from '../src/core/launch-model-capability.js';
import { cliHasNoRawPassthroughSurface } from '../src/core/passthrough-commands.js';
import {
  DEFAULT_MODEL_VALUE_PATTERN,
  MODEL_SLUG_PATTERN,
  isSessionModelPickerValue,
} from '../src/core/model-value-pattern.js';
import {
  groupModelSettings,
  isGroupModelCliId,
  normalizeGroupDefaultModels,
  parseGroupDefaultModels,
} from '../src/core/group-default-models.js';
import { resolveSessionLaunchEffort, resolveSessionLaunchModelChoice, resolveSessionModelPinView } from '../src/core/session-model.js';
import { __testOnly_sessionAgentConfig } from '../src/core/worker-pool.js';
import {
  LINBO_REASONING_EFFORTS,
  cliModelMayKeepReasoningEffort,
  cliModelSupportsReasoningEffort,
  isConfigurableReasoningCliId,
  linboReasoningEffortsForModel,
  reasoningEffortsForCliModel,
} from '../src/services/codex-reasoning-effort.js';
import { buildModelChoicesResponse, createModelCatalog } from '../src/services/model-catalog.js';
import { hasAppRunnerOscControlChannel } from '../src/services/turn-terminal-capability.js';
import { runnerFinalOutcome } from '../src/services/runner-final-outcome.js';
import { catalogModelLabels, liveLinboReasoningEfforts } from '../src/dashboard/web/bot-defaults.js';
import { GroupDefaultModelsRow } from '../src/dashboard/web/group-default-models.js';
import { DropdownField, ModelPickerField } from '../src/dashboard/web/field-controls.js';
import { summarizeBotSettings } from '../src/dashboard/web/group-settings-summary.js';
import { withCardRuntimeIdentity } from '../src/core/card-runtime-identity.js';
import { buildNewTopicPrompt } from '../src/core/session-manager.js';
import {
  DEFAULT_LINBO_RUNNER_TIMEOUT_MS,
  LinboStreamAccumulator,
  buildLinboTurnArgs,
  isLinboLocalModel,
  isLinboThinkingLevel,
  linboHybridCloudModel,
  parseLinboChatModelsCatalog,
  parseLinboLegacyModelListEntries,
  resolveLinboRunnerTimeoutMs,
} from '../src/linbo-protocol.js';
import { RunnerControlDecoder } from '../src/adapters/cli/runner-control-channel.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { readJsonLines } from './helpers/read-json-lines.js';

function decodeOscMarkers(stdout: string): Array<{ kind: string; payload: unknown }> {
  const markers: Array<{ kind: string; payload: unknown }> = [];
  const decoder = new RunnerControlDecoder();
  decoder.push(stdout, true, body => {
    const colon = body.indexOf(':');
    if (colon < 0) return;
    const kind = body.slice(0, colon);
    const payload = JSON.parse(Buffer.from(body.slice(colon + 1), 'base64').toString('utf8'));
    markers.push({ kind, payload });
  });
  return markers;
}

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const RUNNER_SCRIPT = resolve('src/linbo-runner.ts');
const children: ChildProcessWithoutNullStreams[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(children.splice(0).map(child => new Promise<void>(done => {
    if (child.exitCode !== null || child.signalCode !== null) {
      done();
      return;
    }
    const force = setTimeout(() => child.kill('SIGKILL'), 2_000);
    child.once('exit', () => {
      clearTimeout(force);
      done();
    });
    child.kill('SIGTERM');
  })));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('linbo-protocol', () => {
  it('bounds runner turn timeouts safely', () => {
    expect(resolveLinboRunnerTimeoutMs(undefined)).toBe(DEFAULT_LINBO_RUNNER_TIMEOUT_MS);
    expect(resolveLinboRunnerTimeoutMs('invalid')).toBe(DEFAULT_LINBO_RUNNER_TIMEOUT_MS);
    expect(resolveLinboRunnerTimeoutMs(0)).toBe(DEFAULT_LINBO_RUNNER_TIMEOUT_MS);
    expect(resolveLinboRunnerTimeoutMs(500)).toBe(10_000);
    expect(resolveLinboRunnerTimeoutMs(99_999_999)).toBe(60 * 60 * 1000);
    expect(resolveLinboRunnerTimeoutMs('45000')).toBe(45_000);
  });

  it('validates thinking levels, omits --thinking for local models, and avoids mixing --resume and --bare', () => {
    expect(isLinboThinkingLevel('high')).toBe(true);
    expect(isLinboThinkingLevel('MINIMAL')).toBe(true);
    expect(isLinboThinkingLevel('ultra')).toBe(false);

    expect(isLinboLocalModel('local')).toBe(true);
    expect(isLinboLocalModel('local:qwen4_35b_a3b')).toBe(true);
    expect(isLinboLocalModel('local:qwen4_35b_a3b@office-mac')).toBe(true);
    expect(isLinboLocalModel('local@office-mac')).toBe(true);
    expect(isLinboLocalModel('qwen4_35b_a3b@office-mac')).toBe(true);
    expect(isLinboLocalModel('ap/gpt-6.2-sol')).toBe(false);
    expect(isLinboLocalModel('provider/model@v2')).toBe(false);
    expect(isLinboLocalModel('hybrid:ap/deepseek-v4.1-flash-1214')).toBe(false);
    expect(isLinboLocalModel('hybrid:qwen4@mac:ap/gpt-6.2-sol')).toBe(false);
    expect(isLinboLocalModel('employee_cloud:foo@bar')).toBe(false);
    expect(isLinboLocalModel('@office-mac')).toBe(false);

    expect(linboHybridCloudModel('hybrid:ap/deepseek-v4.1-flash-1214')).toBe('ap/deepseek-v4.1-flash-1214');
    expect(linboHybridCloudModel('hybrid:qwen4_35b_a3b:ap/deepseek-v4.1-flash-1214')).toBe('ap/deepseek-v4.1-flash-1214');
    expect(linboHybridCloudModel('hybrid:qwen4@mac:ap/gpt-6.2-sol')).toBe('ap/gpt-6.2-sol');
    expect(linboHybridCloudModel('ap/gpt-6.2-sol')).toBeUndefined();

    expect(buildLinboTurnArgs({
      model: 'ap/gpt-6.2-sol',
      thinking: 'high',
      resumeChatId: 'chat_123',
      bare: true,
      attachments: ['/tmp/a.png', '/tmp/a.png', '/tmp/b.pdf'],
      extraArgs: ['--verbose'],
    })).toEqual([
      '-p', '-', '--json',
      '--model', 'ap/gpt-6.2-sol',
      '--thinking', 'high',
      '--resume', 'chat_123',
      '-a', '/tmp/a.png',
      '-a', '/tmp/b.pdf',
      '--verbose',
    ]);

    // Local models (including paired peer shorthands) do not support --thinking / --effort.
    expect(buildLinboTurnArgs({
      model: 'local:qwen4_35b_a3b',
      thinking: 'high',
    })).toEqual([
      '-p', '-', '--json',
      '--model', 'local:qwen4_35b_a3b',
    ]);
    expect(buildLinboTurnArgs({
      model: 'qwen4_35b_a3b@office-mac',
      thinking: 'high',
    })).toEqual([
      '-p', '-', '--json',
      '--model', 'qwen4_35b_a3b@office-mac',
    ]);
    expect(buildLinboTurnArgs({ model: 'local', thinking: 'medium' })).toEqual([
      '-p', '-', '--json', '--model', 'local',
    ]);
    expect(buildLinboTurnArgs({ model: 'hybrid:ap/deepseek-v4.1-flash-1214', thinking: 'high' })).toEqual([
      '-p', '-', '--json', '--model', 'hybrid:ap/deepseek-v4.1-flash-1214', '--thinking', 'high',
    ]);
    expect(buildLinboTurnArgs({ model: 'hybrid:qwen4@mac:ap/gpt-6.2-sol', thinking: 'high' })).toEqual([
      '-p', '-', '--json', '--model', 'hybrid:qwen4@mac:ap/gpt-6.2-sol', '--thinking', 'high',
    ]);

    expect(buildLinboTurnArgs({ model: 'auto', bare: true })).toEqual([
      '-p', '-', '--json', '--bare',
    ]);
  });

  it('parses unified `linbo chat models --json` with cloud, local, peer, effort levels, and hybrid synthesis', () => {
    const payload = JSON.stringify({
      defaultModel: 'local:qwen4_35b_a3b',
      hybridSupported: true,
      hybridSyntax: 'hybrid:<cloudModelId>',
      models: [
        {
          id: 'ap/gpt-6.2-sol',
          name: 'gpt-6.2-sol',
          kind: 'employee_cloud',
          available: true,
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultEffortLevel: 'medium',
        },
        {
          id: 'ap/deepseek-v4.1-flash-1214',
          name: 'deepseek-v4.1-flash-1214',
          kind: 'employee_cloud',
          available: true,
          supportsEffort: true,
          supportedEffortLevels: ['off', 'low', 'high', 'max'],
          defaultEffortLevel: 'high',
        },
        {
          id: 'local:qwen4_35b_a3b',
          name: 'Qwen4 35B',
          kind: 'local_sophon',
          available: true,
          supportsEffort: false,
          supportedEffortLevels: [],
        },
        {
          id: 'local:qwen3_8_27b',
          name: 'Qwen3.8 27B',
          kind: 'local_sophon',
          available: false,
          supportsEffort: false,
          supportedEffortLevels: [],
        },
        {
          id: 'qwen4_35b_a3b@office-mac',
          name: 'Qwen4 35B',
          peerId: 'peer-1',
          peerName: 'Office Mac',
          kind: 'local_sophon',
          available: true,
          supportsEffort: false,
          supportedEffortLevels: [],
        },
      ],
    });

    const catalog = parseLinboChatModelsCatalog(payload);
    expect(catalog?.defaultModel).toBe('local:qwen4_35b_a3b');
    expect(catalog?.models.map(m => m.id)).toEqual([
      'ap/gpt-6.2-sol',
      'ap/deepseek-v4.1-flash-1214',
      'local:qwen4_35b_a3b',
      'qwen4_35b_a3b@office-mac',
      'local',
      'hybrid:ap/gpt-6.2-sol',
      'hybrid:ap/deepseek-v4.1-flash-1214',
    ]);

    const caps = toLinboModelCapabilities(catalog!.models);
    expect(caps).toEqual([
      {
        slug: 'ap/gpt-6.2-sol',
        displayName: 'gpt-6.2-sol',
        serviceTiers: [],
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultReasoningEffort: 'medium',
      },
      {
        slug: 'ap/deepseek-v4.1-flash-1214',
        displayName: 'deepseek-v4.1-flash-1214',
        serviceTiers: [],
        reasoningEfforts: ['low', 'high', 'max'],
        defaultReasoningEffort: 'high',
      },
      {
        slug: 'local:qwen4_35b_a3b',
        displayName: 'Qwen4 35B',
        serviceTiers: [],
        reasoningEfforts: [],
      },
      {
        slug: 'qwen4_35b_a3b@office-mac',
        displayName: 'Qwen4 35B @ Office Mac',
        serviceTiers: [],
        reasoningEfforts: [],
      },
      {
        slug: 'local',
        displayName: 'Local (Auto)',
        serviceTiers: [],
        reasoningEfforts: [],
      },
      {
        slug: 'hybrid:ap/gpt-6.2-sol',
        displayName: 'Hybrid · gpt-6.2-sol',
        serviceTiers: [],
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultReasoningEffort: 'medium',
      },
      {
        slug: 'hybrid:ap/deepseek-v4.1-flash-1214',
        displayName: 'Hybrid · deepseek-v4.1-flash-1214',
        serviceTiers: [],
        reasoningEfforts: ['low', 'high', 'max'],
        defaultReasoningEffort: 'high',
      },
    ]);

    // Cloud-only host (no available local models): must not emit `local` or `hybrid:*`.
    const cloudOnly = JSON.stringify({
      defaultModel: 'ap/gpt-6.2-sol',
      hybridSupported: true,
      models: [
        { id: 'ap/gpt-6.2-sol', name: 'gpt-6.2-sol', kind: 'employee_cloud', available: true, supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
        { id: 'local:qwen3_0_6b', name: 'Qwen3 0.6B', kind: 'local_sophon', available: false, supportsEffort: false, supportedEffortLevels: [] },
      ],
    });
    expect(parseLinboChatModelsCatalog(cloudOnly)?.models.map(m => m.id)).toEqual(['ap/gpt-6.2-sol']);

    // Zero available models must return [] (never a fake ['local']).
    expect(parseLinboChatModelsCatalog(JSON.stringify({ defaultModel: null, models: [] }))?.models).toEqual([]);
    expect(parseLinboChatModelsCatalog(JSON.stringify({
      models: [{ id: 'local:qwen3_0_6b', kind: 'local_sophon', available: false }],
    }))?.models).toEqual([]);
  });

  it('parses legacy `linbo model list --json` and never fabricates `local` when zero chat models are installed', () => {
    const sample = JSON.stringify({
      modelsDir: '/tmp/models',
      models: [
        { id: 'qwen3.5-4b', displayName: 'Qwen3.5-4B', kind: 'local_chat', downloaded: true, installState: 'installed', capabilities: { chat: true } },
        { id: 'qwen4-35b-a3b', displayName: 'Qwen4-35B-A3B', kind: 'local_chat', downloaded: false, installState: 'installed', capabilities: { chat: true } },
        { id: 'not-downloaded', kind: 'local_chat', downloaded: false, installState: 'not_installed', capabilities: { chat: true } },
        { id: 'bge-embed', kind: 'embedding', downloaded: true, installState: 'installed', capabilities: { chat: false } },
      ],
    });
    expect(parseLinboChatModelsCatalog(sample)).toBeNull();
    expect(parseLinboLegacyModelListEntries(sample).map(e => [e.id, e.name, e.supportedEffortLevels])).toEqual([
      ['local:qwen3.5-4b', 'Qwen3.5-4B', []],
      ['local:qwen4-35b-a3b', 'Qwen4-35B-A3B', []],
      ['local', 'Local (Auto)', []],
    ]);

    // Regression: Linux/empty-local host returning 0 installed models must yield [] (not ['local']).
    const emptyLegacy = JSON.stringify({
      modelsDir: '/tmp/models',
      models: [
        { id: 'qwen3.5-4b', kind: 'local_chat', downloaded: false, installState: 'not_installed', capabilities: { chat: true } },
        { id: 'bge-embed', kind: 'text_embedding', downloaded: true, installState: 'installed' },
      ],
    });
    expect(parseLinboLegacyModelListEntries(emptyLegacy)).toEqual([]);
    expect(parseLinboChatModelsCatalog('not-json')).toBeNull();
    expect(parseLinboLegacyModelListEntries('not-json')).toEqual([]);
  });

  it('folds NDJSON stream events into chatId, model, tool callbacks, and terminal summaries', () => {
    const chatIds: string[] = [];
    const models: string[] = [];
    const tools: string[] = [];
    const acc = new LinboStreamAccumulator({
      onChatId: id => chatIds.push(id),
      onModel: model => models.push(model),
      onToolStart: tool => tools.push(`start:${tool}`),
      onToolEnd: (tool, isError) => tools.push(`end:${tool}:${isError}`),
    });
    acc.pushLine(JSON.stringify({ type: 'opened', chatId: 'chat_01', model: 'ap/gpt-6.2-sol' }));
    acc.pushLine(JSON.stringify({ type: 'tool_start', tool: 'read_file' }));
    acc.pushLine(JSON.stringify({ type: 'tool_end', tool: 'read_file', isError: false }));
    acc.pushLine(JSON.stringify({ type: 'text_delta', text: 'Hello ' }));
    acc.pushLine(JSON.stringify({ type: 'text_delta', text: 'Linbo' }));
    acc.pushLine(JSON.stringify({ type: 'turn_done', turnId: 'turn_9', state: 'completed', text: 'Hello Linbo!' }));

    expect(chatIds).toEqual(['chat_01']);
    expect(models).toEqual(['ap/gpt-6.2-sol']);
    expect(tools).toEqual(['start:read_file', 'end:read_file:false']);
    expect(acc.finish()).toEqual({
      chatId: 'chat_01',
      turnId: 'turn_9',
      model: 'ap/gpt-6.2-sol',
      finalText: 'Hello Linbo!',
      state: 'completed',
      errorCode: undefined,
      errorDetail: undefined,
      sawStructuredEvent: true,
    });
  });

  it('captures session_info fallback chatId and error/cancelled terminal states', () => {
    const errAcc = new LinboStreamAccumulator();
    errAcc.pushLine(JSON.stringify({ type: 'session_info', chatId: 'chat_err' }));
    errAcc.pushLine(JSON.stringify({ type: 'error', code: 'model_unavailable', detail: 'local model offline' }));
    const errSummary = errAcc.finish();
    expect(errSummary.chatId).toBe('chat_err');
    expect(errSummary.state).toBe('failed');
    expect(errSummary.errorCode).toBe('model_unavailable');
    expect(errSummary.errorDetail).toBe('local model offline');

    const cancelAcc = new LinboStreamAccumulator();
    cancelAcc.pushLine(JSON.stringify({ type: 'turn_done', state: 'cancelled', text: 'partial' }));
    expect(cancelAcc.finish().state).toBe('cancelled');
  });
});

describe('Linbo CLI adapter registration and contracts', () => {
  it('registers cliId, display name, short alias, setup choice, and capability gates', () => {
    expect(CLI_ID_CHOICES['41']).toBe('linbo');
    expect(resolveCliId('41')).toBe('linbo');
    expect(resolveCliId('linbo')).toBe('linbo');
    expect(CLI_DISPLAY_NAMES.linbo).toBe('Linbo');
    expect(resolveCliName('linbo')).toEqual({ kind: 'cli', cliId: 'linbo' });
    expect(resolveCliName('lb')).toEqual({ kind: 'cli', cliId: 'linbo' });

    const adapter = createCliAdapterSync('linbo', '/bin/true');
    expect(adapter.id).toBe('linbo');
    expect(adapter.resolvedBin).toBe(process.execPath);
    expect(adapter.runnerFramedInput).toBe(true);
    expect(adapter.reliableTurnTerminal).toBe(true);
    expect(adapter.resumeRequiresCliSessionId).toBe(true);
    expect(adapter.modelChoices).toBeUndefined();

    expect(botAcceptsLaunchModel({ cliId: 'linbo' })).toBe(true);
    expect(hasAppRunnerOscControlChannel('linbo', adapter)).toBe(true);
    expect(cliHasNoRawPassthroughSurface('linbo')).toBe(true);
    expect(backendCliCompatibilityError('zmx', 'linbo', adapter)).toMatch(/zmx/i);
    expect(backendCliCompatibilityError('hc', 'linbo', adapter)).toMatch(/hc/i);
    expect(isConfigurableReasoningCliId('linbo')).toBe(true);
    expect(reasoningEffortsForCliModel('linbo', 'ap/gpt-6.2-sol')).toEqual(LINBO_REASONING_EFFORTS);
    expect(reasoningEffortsForCliModel('linbo', 'local:qwen3.5-4b')).toEqual([]);
    expect(reasoningEffortsForCliModel('linbo', 'local')).toEqual([]);
    expect(reasoningEffortsForCliModel('linbo', 'local@office-mac')).toEqual([]);
    expect(reasoningEffortsForCliModel('linbo', 'qwen4_35b_a3b@office-mac')).toEqual([]);
    expect(reasoningEffortsForCliModel('linbo', 'hybrid:ap/deepseek-v4.1-flash-1214')).toEqual(LINBO_REASONING_EFFORTS);

    const linboCatalog = [
      { slug: 'ap/deepseek-v4.1-flash-1214', reasoningEfforts: ['low', 'high', 'max'] },
      { slug: 'ap/doubao-seed-2.1-lite', reasoningEfforts: ['low', 'medium', 'high'] },
      { slug: 'local:qwen4_35b_a3b', reasoningEfforts: [] },
    ];
    expect(linboReasoningEffortsForModel('ap/deepseek-v4.1-flash-1214', linboCatalog)).toEqual(['low', 'high', 'max']);
    expect(linboReasoningEffortsForModel('ap/doubao-seed-2.1-lite', linboCatalog)).toEqual(['low', 'medium', 'high']);
    expect(linboReasoningEffortsForModel('local:qwen4_35b_a3b', linboCatalog)).toEqual([]);
    expect(linboReasoningEffortsForModel('hybrid:qwen4_35b_a3b:ap/deepseek-v4.1-flash-1214', linboCatalog)).toEqual(['low', 'high', 'max']);
    expect(liveLinboReasoningEfforts({
      'ap/deepseek-v4.1-flash-1214': ['low', 'high', 'max'],
      'local:qwen4_35b_a3b': [],
    }, 'hybrid:qwen4_35b_a3b:ap/deepseek-v4.1-flash-1214')).toEqual(['low', 'high', 'max']);
    expect(resolveSessionLaunchEffort(
      { session: { cliId: 'linbo' } },
      { cliId: 'linbo', model: 'local:qwen4_35b_a3b' },
      'local:qwen4_35b_a3b',
      'high',
    )).toBeUndefined();
    expect(resolveSessionLaunchEffort(
      { session: { cliId: 'linbo' } },
      { cliId: 'linbo', model: 'ap/gpt-6.2-sol' },
      'ap/gpt-6.2-sol',
      'high',
    )).toBe('high');

    // Paired peer IDs with `@` and hybrid specs pass shared model value patterns.
    for (const valid of [
      'ap/gpt-6.2-sol',
      'local:qwen4_35b_a3b',
      'qwen4_35b_a3b@office-mac',
      'local@office-mac',
      'hybrid:ap/deepseek-v4.1-flash-1214',
      'hybrid:qwen4_35b_a3b:ap/deepseek-v4.1-flash-1214',
    ]) {
      expect(MODEL_SLUG_PATTERN.test(valid)).toBe(true);
      expect(DEFAULT_MODEL_VALUE_PATTERN.test(valid)).toBe(true);
      expect(isSessionModelPickerValue(valid)).toBe(true);
    }
    expect(MODEL_SLUG_PATTERN.test('@leading-at')).toBe(false);
    expect(MODEL_SLUG_PATTERN.test('has space')).toBe(false);

    expect(runnerFinalOutcome('linbo', undefined)).toEqual({ status: 'completed' });
    expect(runnerFinalOutcome('linbo', 'cancelled')).toEqual({ status: 'cancelled', errorCode: 'cancelled' });
    expect(runnerFinalOutcome('linbo', 'model_unavailable')).toEqual({ status: 'failed', errorCode: 'execution_failed' });
  });

  it('builds runner args, omits --reasoning-effort for local models, and writes framed input with localImages', async () => {
    const adapter = createLinboAdapter('/usr/local/bin/linbo');
    const cloudArgs = adapter.buildArgs({
      sessionId: 'sess-linbo-1',
      resume: true,
      resumeSessionId: 'chat_abc',
      workingDir: '/work/repo',
      model: 'ap/gpt-6.2-sol',
      reasoningEffort: 'xhigh',
      turnTimeoutMs: 120_000,
      botName: 'LinboBot',
      botOpenId: 'ou_bot',
      locale: 'zh',
      noTransport: true,
    });
    expect(cloudArgs[0]).toMatch(/linbo-runner\.js$/);
    expect(cloudArgs).toContain('--session-id');
    expect(cloudArgs).toContain('sess-linbo-1');
    expect(cloudArgs).toContain('--linbo-bin');
    expect(cloudArgs).toContain('--resume-session-id');
    expect(cloudArgs).toContain('chat_abc');
    expect(cloudArgs).toContain('--model');
    expect(cloudArgs).toContain('ap/gpt-6.2-sol');
    expect(cloudArgs).toContain('--reasoning-effort');
    expect(cloudArgs).toContain('xhigh');
    expect(cloudArgs).toContain('--turn-timeout-ms');
    expect(cloudArgs).toContain('120000');
    expect(cloudArgs).toContain('--no-transport');

    const localArgs = adapter.buildArgs({
      sessionId: 'sess-linbo-local',
      resume: false,
      resumeSessionId: null,
      model: 'local:qwen4_35b_a3b',
      reasoningEffort: 'high',
    });
    expect(localArgs).toContain('--model');
    expect(localArgs).toContain('local:qwen4_35b_a3b');
    expect(localArgs).not.toContain('--reasoning-effort');

    const peerLocalArgs = adapter.buildArgs({
      sessionId: 'sess-linbo-peer',
      resume: false,
      resumeSessionId: null,
      model: 'qwen4_35b_a3b@office-mac',
      reasoningEffort: 'high',
    });
    expect(peerLocalArgs).toContain('--model');
    expect(peerLocalArgs).toContain('qwen4_35b_a3b@office-mac');
    expect(peerLocalArgs).not.toContain('--reasoning-effort');

    const autoArgs = adapter.buildArgs({
      sessionId: 'sess-linbo-2',
      resume: false,
      resumeSessionId: null,
      model: 'auto',
    });
    expect(autoArgs).not.toContain('--model');

    expect(adapter.buildResumeCommand!({ cliSessionId: "chat'1", workingDir: '/tmp' }))
      .toBe("linbo --resume 'chat'\\''1'");
    expect(adapter.buildResumeCommand!({ cliSessionId: '', workingDir: '/tmp' })).toBeNull();

    const written: string[] = [];
    const pty = {
      write: (data: string) => {
        written.push(data);
        return true;
      },
    } as any;
    const res = await adapter.writeInput(pty, 'describe this image', {
      turnId: 'turn-7',
      dispatchAttempt: 2,
      localImages: ['/tmp/photo.png'],
    });
    expect(res).toEqual({ submitted: true, submissionDisposition: 'submitted' });
    expect(written).toHaveLength(1);
    expect(written[0]!.startsWith('::botmux-linbo:')).toBe(true);
    const decoded = JSON.parse(
      Buffer.from(written[0]!.slice('::botmux-linbo:'.length).trim(), 'base64').toString('utf8'),
    );
    expect(decoded).toEqual({
      type: 'message',
      content: 'describe this image',
      replyTurnId: 'turn-7',
      replyDispatchAttempt: 2,
      localImages: ['/tmp/photo.png'],
    });
  });
  it('probes `linbo chat models --json` first, falls back to `model list --json` on legacy CLIs, and feeds model-catalog', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-linbo-probe-'));
    tempDirs.push(dir);
    const fakeBin = join(dir, 'fake-linbo.mjs');
    const modePath = join(dir, 'mode.txt');
    const logPath = join(dir, 'probe-calls.jsonl');
    // The probe env narrows PATH to the test runtime's directory; resolve the
    // fixture interpreter from this runtime so the shebang works under both
    // vitest (node) and `bun test` (bun, whose bin dir has no `node` shim).
    writeFileSync(fakeBin, `#!/usr/bin/env ${basename(process.execPath)}
import { appendFileSync, readFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(argv) + '\\n');
const mode = readFileSync(${JSON.stringify(modePath)}, 'utf8').trim();
if (argv[0] === 'chat' && argv[1] === 'models') {
  if (mode === 'chat_ok') {
    process.stdout.write(JSON.stringify({
      defaultModel: 'local:qwen4_35b_a3b',
      hybridSupported: true,
      models: [
        { id: 'ap/deepseek-v4.1-flash-1214', name: 'deepseek-v4.1-flash-1214', kind: 'employee_cloud', available: true, supportsEffort: true, supportedEffortLevels: ['off', 'low', 'high', 'max'], defaultEffortLevel: 'high' },
        { id: 'local:qwen4_35b_a3b', name: 'Qwen4 35B', kind: 'local_sophon', available: true, supportsEffort: false, supportedEffortLevels: [] },
        { id: 'local:qwen3_0_6b', name: 'Qwen3 0.6B', kind: 'local_sophon', available: false, supportsEffort: false, supportedEffortLevels: [] },
      ],
    }));
    process.exit(0);
  }
  if (mode === 'chat_empty') {
    process.stdout.write(JSON.stringify({ defaultModel: null, models: [] }));
    process.exit(0);
  }
  process.stderr.write('unknown subcommand: models\\n');
  process.exit(1);
}
if (argv[0] === 'model' && argv[1] === 'list') {
  if (mode === 'legacy_ok') {
    process.stdout.write(JSON.stringify({
      modelsDir: '/tmp/models',
      models: [
        { id: 'qwen3_5_4b', displayName: 'Qwen3.5-4B', kind: 'local_chat', downloaded: true, installState: 'installed', capabilities: { chat: true } },
      ],
    }));
    process.exit(0);
  }
  if (mode === 'legacy_empty') {
    process.stdout.write(JSON.stringify({ modelsDir: '/tmp/models', models: [] }));
    process.exit(0);
  }
}
process.exit(1);
`, 'utf8');
    chmodSync(fakeBin, 0o755);

    const adapter = createLinboAdapter(fakeBin);

    // 1. Modern Linbo >= 0.2.10: uses `linbo chat models --json` and surfaces labels + per-model efforts.
    writeFileSync(modePath, 'chat_ok');
    const caps = await adapter.detectModelCapabilities!({ env: process.env });
    expect(caps?.map(c => c.slug)).toEqual([
      'ap/deepseek-v4.1-flash-1214',
      'local:qwen4_35b_a3b',
      'local',
      'hybrid:ap/deepseek-v4.1-flash-1214',
    ]);
    expect(catalogModelLabels(caps!.map(c => c.slug), caps!, 'linbo')).toEqual({
      'ap/deepseek-v4.1-flash-1214': 'deepseek-v4.1-flash-1214',
      'local:qwen4_35b_a3b': 'Qwen4 35B',
      local: 'Local (Auto)',
      'hybrid:ap/deepseek-v4.1-flash-1214': 'Hybrid · deepseek-v4.1-flash-1214',
    });

    const response = await buildModelChoicesResponse('linbo', {
      adapterFactory: () => adapter,
      runtimeExecutable: fakeBin,
      runtimeContext: 'linbo-chat-ok',
      probeEnv: { ...process.env, HOME: dir },
    });
    expect(response.source).toBe('live');
    expect(response.models).toEqual([
      'ap/deepseek-v4.1-flash-1214',
      'local:qwen4_35b_a3b',
      'local',
      'hybrid:ap/deepseek-v4.1-flash-1214',
    ]);
    expect(response.reasoningEffortsByModel).toEqual({
      'ap/deepseek-v4.1-flash-1214': ['low', 'high', 'max'],
      'local:qwen4_35b_a3b': [],
      local: [],
      'hybrid:ap/deepseek-v4.1-flash-1214': ['low', 'high', 'max'],
    });
    expect(response.modelCapabilities?.find(c => c.slug === 'local:qwen4_35b_a3b')?.displayName).toBe('Qwen4 35B');

    // 2. Empty `chat models --json` returns null without falling back to `model list --json`.
    writeFileSync(modePath, 'chat_empty');
    const callsBeforeEmpty = readJsonLines(logPath).length;
    expect(await adapter.detectModelCapabilities!({ env: process.env })).toBeNull();
    const emptyCalls = readJsonLines(logPath).slice(callsBeforeEmpty);
    expect(emptyCalls).toEqual([['chat', 'models', '--json']]);

    // 3. Legacy Linbo < 0.2.10: `chat models` fails → falls back to `model list --json`.
    writeFileSync(modePath, 'legacy_ok');
    const legacyCaps = await adapter.detectModelCapabilities!({ env: process.env });
    expect(legacyCaps?.map(c => c.slug)).toEqual(['local:qwen3_5_4b', 'local']);
    expect(legacyCaps?.every(c => Array.isArray(c.reasoningEfforts) && c.reasoningEfforts.length === 0)).toBe(true);

    // 4. Legacy Linbo with 0 installed local models → returns null (model-catalog falls back to static empty list, NOT ['local']).
    writeFileSync(modePath, 'legacy_empty');
    expect(await adapter.detectModelCapabilities!({ env: process.env })).toBeNull();
    const staticFallback = await buildModelChoicesResponse('linbo', {
      adapterFactory: () => adapter,
      runtimeExecutable: fakeBin,
      runtimeContext: 'linbo-legacy-empty',
      probeEnv: { ...process.env, HOME: dir },
    });
    expect(staticFallback.source).toBe('static');
    expect(staticFallback.models).toEqual([]);

    // 5. Missing binary fails soft without spawning fallback.
    const missing = createLinboAdapter(join(dir, 'nonexistent-linbo-bin'));
    expect(await missing.detectModelCapabilities!({ env: process.env })).toBeNull();

    // 6. Dashboard-style probe honors `probeEnv.LINBO_BIN` even when `runtimeExecutable` is unset and `linbo` is not on PATH.
    writeFileSync(modePath, 'chat_ok');
    const seenFactoryOverrides: Array<string | undefined> = [];
    const envBinResponse = await buildModelChoicesResponse('linbo', {
      runtimeContext: 'linbo-env-bin-only',
      probeEnv: { HOME: dir, PATH: dirname(process.execPath), LINBO_BIN: fakeBin },
      resolveExecutable: async command => {
        if (command === fakeBin) return fakeBin;
        throw new Error(`unexpected lookup: ${command}`);
      },
      adapterFactory: async (requestedCliId, pathOverride) => {
        seenFactoryOverrides.push(pathOverride);
        const command = pathOverride ?? rawCliExecutable(requestedCliId);
        return createCliAdapterSync(requestedCliId, command);
      },
    });
    expect(seenFactoryOverrides).toEqual([fakeBin]);
    expect(envBinResponse.source).toBe('live');
    expect(envBinResponse.models).toContain('ap/deepseek-v4.1-flash-1214');

    // 7. Cache invalidates immediately when `~/.linbo/auth.json` changes.
    const isolatedHome = join(dir, 'home-cache');
    mkdirSync(join(isolatedHome, '.linbo'), { recursive: true });
    writeFileSync(join(isolatedHome, '.linbo', 'auth.json'), '{"loggedIn":false}');
    writeFileSync(modePath, 'chat_ok');
    const catalog = createModelCatalog();
    const callsBeforeCache = readJsonLines(logPath).length;
    await catalog.detectModelCatalog('linbo', {
      adapterFactory: () => adapter,
      runtimeExecutable: fakeBin,
      probeEnv: { ...process.env, HOME: isolatedHome },
    });
    await catalog.detectModelCatalog('linbo', {
      adapterFactory: () => adapter,
      runtimeExecutable: fakeBin,
      probeEnv: { ...process.env, HOME: isolatedHome },
    });
    expect(readJsonLines(logPath).length - callsBeforeCache).toBe(1);
    writeFileSync(join(isolatedHome, '.linbo', 'auth.json'), '{"loggedIn":true,"token":"updated"}');
    await catalog.detectModelCatalog('linbo', {
      adapterFactory: () => adapter,
      runtimeExecutable: fakeBin,
      probeEnv: { ...process.env, HOME: isolatedHome },
    });
    expect(readJsonLines(logPath).length - callsBeforeCache).toBe(2);
  });

  it('preserves valid Linbo session reasoningEffort on disk when launching a local model, while still purging illegal levels', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-linbo-session-'));
    tempDirs.push(dir);
    const previousDataDir = config.session.dataDir;
    const appId = 'app-linbo-preserve';
    config.session.dataDir = join(dir, 'session-store');
    initSessionStore(appId, { owner: true });
    try {
      const makeDs = (effort: 'high' | 'ultra') => {
        const session = createSession('oc_linbo_preserve', `om_linbo_${effort}`, 'Linbo preserve', 'group', 'thread');
        Object.assign(session, {
          larkAppId: appId,
          cliId: 'linbo' as const,
          workingDir: '/tmp',
          reasoningEffort: effort,
        });
        updateSession(session);
        return { larkAppId: appId, session } as any;
      };

      // Valid cloud effort is omitted on local launch, NOT erased from session state or SQLite.
      const ds = makeDs('high');
      const localLaunch = __testOnly_sessionAgentConfig(ds, {
        larkAppId: appId,
        cliId: 'linbo',
        model: 'local:qwen4_35b_a3b',
        workingDir: '/tmp',
      } as any);
      expect(localLaunch.model).toBe('local:qwen4_35b_a3b');
      expect(localLaunch.reasoningEffort).toBeUndefined();
      expect(ds.session.reasoningEffort).toBe('high');
      expect(getSession(ds.session.sessionId)?.reasoningEffort).toBe('high');

      // Paired peer local shorthand also omits on launch while preserving on disk.
      const peerLaunch = __testOnly_sessionAgentConfig(ds, {
        larkAppId: appId,
        cliId: 'linbo',
        model: 'qwen4_35b_a3b@office-mac',
        workingDir: '/tmp',
      } as any);
      expect(peerLaunch.reasoningEffort).toBeUndefined();
      expect(ds.session.reasoningEffort).toBe('high');
      expect(getSession(ds.session.sessionId)?.reasoningEffort).toBe('high');

      // Switching back to a cloud model restores the preserved effort.
      const cloudLaunch = __testOnly_sessionAgentConfig(ds, {
        larkAppId: appId,
        cliId: 'linbo',
        model: 'ap/gpt-6.2-sol',
        workingDir: '/tmp',
      } as any);
      expect(cloudLaunch.reasoningEffort).toBe('high');

      // Illegal effort ('ultra') is still purged from memory and SQLite even on a local model.
      const illegalDs = makeDs('ultra');
      const purgedLaunch = __testOnly_sessionAgentConfig(illegalDs, {
        larkAppId: appId,
        cliId: 'linbo',
        model: 'local:qwen4_35b_a3b',
        workingDir: '/tmp',
      } as any);
      expect(purgedLaunch.reasoningEffort).toBeUndefined();
      expect(illegalDs.session.reasoningEffort).toBeUndefined();
      expect(getSession(illegalDs.session.sessionId)?.reasoningEffort).toBeUndefined();
    } finally {
      config.session.dataDir = previousDataDir;
    }
  });

  it('keeps a legal Linbo preference dormant without launching or presenting it on local models', () => {
    const local = 'local:qwen4_35b_a3b';
    const cloud = 'ap/doubao-seed-2.1-lite';
    expect(cliModelMayKeepReasoningEffort('linbo', local, 'high')).toBe(true);
    expect(cliModelMayKeepReasoningEffort('linbo', 'qwen4_35b_a3b@office-mac', 'high')).toBe(true);
    expect(cliModelMayKeepReasoningEffort('linbo', local, 'ultra')).toBe(false);
    expect(cliModelSupportsReasoningEffort('linbo', local, 'high')).toBe(false);

    const localPin = { cliId: 'linbo', model: local, effort: 'high', source: 'command', setBy: 'owner', setAt: 'now' } as const;
    expect(resolveSessionLaunchEffort(
      { session: { cliId: 'linbo', modelPin: localPin } },
      { cliId: 'linbo' }, local, 'high',
    )).toBeUndefined();
    expect(resolveSessionLaunchEffort(
      { session: { cliId: 'linbo', modelPin: localPin,
        dispatchLaunchSpec: { effective: { model: local, reasoningEffort: 'high' } } } },
      { cliId: 'linbo' }, local, 'high',
    )).toBeUndefined();

    const ds: any = {
      session: {
        cliId: 'linbo', model: local, reasoningEffort: 'high',
        modelPin: { cliId: 'linbo', model: 'ap/pinned-cloud', effort: 'max', source: 'command', setBy: 'owner', setAt: 'now' },
      },
      activeModel: local,
      activeReasoningEffort: undefined,
    };
    expect(withCardRuntimeIdentity(ds, {}).reasoningEffort).toBeUndefined();
    expect(resolveSessionModelPinView(ds, { cliId: 'linbo', model: local })!.pendingEffortNote).toBeUndefined();
    expect(ds.session.reasoningEffort).toBe('high');

    ds.session.model = cloud;
    ds.activeModel = cloud;
    expect(withCardRuntimeIdentity(ds, {}).reasoningEffort).toBe('high');
    const cloudPin = resolveSessionModelPinView(ds, { cliId: 'linbo', model: cloud })!;
    expect(cloudPin.pendingEffortNote).toContain(cloud);
    expect(cloudPin.pendingEffortNote).toContain('high');
  });
});

describe('Linbo per-group default model support', () => {
  it('persists linbo group defaults with model & reasoningEffort and resolves topic precedence', () => {
    expect(isGroupModelCliId('linbo')).toBe(true);
    const parsed = parseGroupDefaultModels({
      linbo: { model: 'local:qwen4-35b-a3b', reasoningEffort: 'high' },
    });
    expect(parsed.linbo).toEqual({ model: 'local:qwen4-35b-a3b', reasoningEffort: 'high' });
    expect(groupModelSettings(parsed.linbo)).toEqual({ model: 'local:qwen4-35b-a3b', reasoningEffort: 'high' });

    const normalized = normalizeGroupDefaultModels({
      oc_linbo_group: { linbo: 'hybrid:cloud-pro' },
    });
    expect(normalized.oc_linbo_group?.linbo).toBe('hybrid:cloud-pro');

    expect(() => parseGroupDefaultModels({
      linbo: { model: 'local', serviceTier: 'priority' },
    })).toThrow('unsupported_service_tier');

    const groupLaunch = resolveSessionLaunchModelChoice(
      {
        session: {
          cliId: 'linbo',
          scope: 'thread',
          chatType: 'group',
          groupDefaultModels: { linbo: { model: 'local:qwen4-35b-a3b', reasoningEffort: 'high' } },
        },
      },
      { cliId: 'linbo', model: 'local:qwen3.5-4b' },
    );
    expect(groupLaunch.model).toBe('local:qwen4-35b-a3b');

    const pinnedLaunch = resolveSessionLaunchModelChoice(
      {
        session: {
          cliId: 'linbo',
          scope: 'thread',
          chatType: 'group',
          groupDefaultModels: { linbo: 'local:qwen4-35b-a3b' },
          modelPin: { cliId: 'linbo', model: 'hybrid:cloud-pro', pinnedAt: 1 },
        },
      },
      { cliId: 'linbo', model: 'local:qwen3.5-4b' },
    );
    expect(pinnedLaunch.model).toBe('hybrid:cloud-pro');
  });

  it('renders Linbo per-group controls with labels, per-model efforts, and overview summary in Dashboard web UI', async () => {
    const writes: Array<{ url: string; body: any }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        const body = JSON.parse(init.body as string);
        writes.push({ url, body });
        return new Response(JSON.stringify({ ok: true, models: body }), { status: 200 });
      }
      return new Response(JSON.stringify(
        url.includes('/models?')
          ? {
              models: ['ap/deepseek-v4.1-flash-1214', 'local:qwen4_35b_a3b'],
              source: 'live',
              modelCapabilities: [
                { slug: 'ap/deepseek-v4.1-flash-1214', displayName: 'deepseek-v4.1-flash-1214', serviceTiers: [] },
                { slug: 'local:qwen4_35b_a3b', displayName: 'Qwen4 35B', serviceTiers: [] },
              ],
              reasoningEffortsByModel: {
                'ap/deepseek-v4.1-flash-1214': ['low', 'high', 'max'],
                'local:qwen4_35b_a3b': [],
              },
            }
          : { options: [{ id: 'linbo', label: 'Linbo', modelChoices: [] }] },
      ));
    }));

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(GroupDefaultModelsRow, {
        chatId: 'oc_linbo_group',
        appId: 'app-linbo',
        botName: 'Linbo Assistant',
        cliId: 'linbo',
        models: { codex: 'gpt-6-sol' },
        onSaved: async () => undefined,
      }));
    });

    const header = renderer.root.findByProps({ className: 'group-default-models-cli' });
    expect(header.children.join('')).toContain('CLI：Linbo');
    expect(globalThis.fetch).toHaveBeenCalledWith('/api/cli-options/models?key=linbo&bot=app-linbo');
    const picker = renderer.root.findByType(ModelPickerField);
    expect(picker.props.options).toEqual(['ap/deepseek-v4.1-flash-1214', 'local:qwen4_35b_a3b']);
    expect(picker.props.modelLabels).toEqual({
      'ap/deepseek-v4.1-flash-1214': 'deepseek-v4.1-flash-1214',
      'local:qwen4_35b_a3b': 'Qwen4 35B',
    });
    expect(renderer.root.findAllByProps({ dataInput: 'group-app-linbo-service-tier' })).toHaveLength(0);

    // Local model disables reasoning effort dropdown cleanly.
    await act(async () => renderer.root.findByType(ModelPickerField).props.onChange('local:qwen4_35b_a3b'));
    expect(renderer.root.findByType(DropdownField).props.disabled).toBe(true);
    expect(renderer.root.findByType(DropdownField).props.options.map((o: { value: string }) => o.value)).toEqual(['']);

    // Cloud model narrows reasoning effort dropdown to its live supported levels.
    await act(async () => renderer.root.findByType(ModelPickerField).props.onChange('ap/deepseek-v4.1-flash-1214'));
    const effortField = renderer.root.findByType(DropdownField);
    expect(effortField.props.disabled).toBe(false);
    expect(effortField.props.options.map((o: { value: string }) => o.value))
      .toEqual(['', 'low', 'high', 'max']);

    await act(async () => effortField.props.onChange('high'));
    await act(async () => renderer.root.findByType('form').props.onSubmit({ preventDefault() {} }));

    expect(writes[0]).toEqual({
      url: '/api/groups/oc_linbo_group/default-models/app-linbo',
      body: { codex: 'gpt-6-sol', linbo: { model: 'ap/deepseek-v4.1-flash-1214', reasoningEffort: 'high' } },
    });
    await act(async () => renderer.unmount());

    const cells = summarizeBotSettings({
      appId: 'app-linbo',
      name: 'Linbo Assistant',
      inChat: true,
      hasRole: false,
      serialInput: false,
      agentCliId: 'linbo',
      agentModel: 'local',
      defaultModels: { linbo: { model: 'ap/deepseek-v4.1-flash-1214', reasoningEffort: 'high' } },
    } as any, (k) => k);
    expect(cells.model).toEqual({ text: 'ap/deepseek-v4.1-flash-1214 · high', tone: 'on' });
  });
});

describe('linbo-runner end-to-end', () => {
  const waitForRunnerCondition = async (
    child: ChildProcessWithoutNullStreams,
    condition: () => boolean,
    label: string,
    output: () => string,
    timeoutMs = 15_000,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline || child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Timed out waiting for ${label}; runner exit=${child.exitCode}/${child.signalCode}\n${output()}`);
      }
      await new Promise(r => setTimeout(r, 25));
    }
  };
  const sendRunnerFrame = (child: ChildProcessWithoutNullStreams, payload: Record<string, unknown>): void => {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
    child.stdin.write(`::botmux-linbo:${encoded}\n`);
  };
  // Both cancellation fixtures emit "opened" only after installing SIGINT.
  // The thread marker also confirms the runner captured the chat ID before Ctrl-C.
  const hasThreadMarker = (stdout: string, threadId: string): boolean =>
    decodeOscMarkers(stdout).some(({ kind, payload }) =>
      kind === 'thread' && (payload as { threadId?: string })?.threadId === threadId);

  it('captures chatId on turn 1 and forwards --resume, --model, --thinking, and -a attachments on turn 2', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-linbo-runner-'));
    tempDirs.push(dir);
    const fakeBin = join(dir, 'fake-linbo.mjs');
    const logPath = join(dir, 'invocations.jsonl');
    const imgPath = join(dir, 'chart.png');
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    writeFileSync(fakeBin, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const stdin = readFileSync(0, 'utf8');
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv, stdin }) + '\\n');
const resumeIdx = argv.indexOf('--resume');
const chatId = resumeIdx >= 0 ? argv[resumeIdx + 1] : 'chat_linbo_42';
const turn = resumeIdx >= 0 ? '2' : '1';
process.stdout.write(JSON.stringify({ type: 'opened', chatId, model: 'ap/gpt-6.2-sol' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'text_delta', text: 'Reply #' + turn + ': ' + stdin.trim() }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn_done', turnId: 'turn_' + turn, state: 'completed', text: 'Reply #' + turn + ': ' + stdin.trim() }) + '\\n');
`, 'utf8');
    chmodSync(fakeBin, 0o755);

    const child = spawnTsScript(RUNNER_SCRIPT, [
      '--session-id', 'linbo-e2e-1',
      '--linbo-bin', fakeBin,
      '--cwd', dir,
      '--model', 'ap/gpt-6.2-sol',
      '--reasoning-effort', 'high',
      '--turn-timeout-ms', '15000',
    ], {
      env: { ...process.env, NODE_ENV: 'test' },
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    children.push(child);

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });

    const waitUntil = async (cond: () => boolean, label: string) => {
      const deadline = Date.now() + 15_000;
      while (!cond()) {
        if (Date.now() > deadline || child.exitCode !== null) {
          throw new Error(`Timed out waiting for ${label}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
        }
        await new Promise(r => setTimeout(r, 25));
      }
    };

    await waitUntil(() => stdout.includes('Linbo CLI runner ready.'), 'runner ready');

    const sendFrame = (payload: Record<string, unknown>) => {
      const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
      child.stdin.write(`::botmux-linbo:${b64}\n`);
    };

    sendFrame({ type: 'message', content: 'first prompt', replyTurnId: 'bt-1', replyDispatchAttempt: 1 });
    await waitUntil(() => existsSync(logPath) && readJsonLines(logPath).length >= 1, 'turn 1 invocation');
    await waitUntil(() => decodeOscMarkers(stdout).some(m => m.kind === 'final' && (m.payload as any)?.turnId === 'bt-1'), 'turn 1 final');

    sendFrame({
      type: 'message',
      content: 'second prompt with image',
      replyTurnId: 'bt-2',
      replyDispatchAttempt: 1,
      localImages: [imgPath],
    });
    await waitUntil(() => readJsonLines(logPath).length >= 2, 'turn 2 invocation');
    await waitUntil(() => decodeOscMarkers(stdout).some(m => m.kind === 'final' && (m.payload as any)?.turnId === 'bt-2'), 'turn 2 final');

    const invocations = readJsonLines(logPath) as Array<{ argv: string[]; stdin: string }>;
    expect(invocations).toHaveLength(2);
    expect(invocations[0]!.argv).toEqual([
      '-p', '-', '--json',
      '--model', 'ap/gpt-6.2-sol',
      '--thinking', 'high',
    ]);
    expect(invocations[0]!.stdin).toBe('first prompt');

    expect(invocations[1]!.argv).toEqual([
      '-p', '-', '--json',
      '--model', 'ap/gpt-6.2-sol',
      '--thinking', 'high',
      '--resume', 'chat_linbo_42',
      '-a', imgPath,
    ]);
    expect(invocations[1]!.stdin).toBe('second prompt with image');

    const markers = decodeOscMarkers(stdout);
    expect(markers.find(m => m.kind === 'thread')?.payload).toEqual({ threadId: 'chat_linbo_42' });
    // Runtime marker is emitted on every turn's `opened.model` so worker restarts/reattaches recover activeModel.
    expect(markers.filter(m => m.kind === 'runtime').map(m => m.payload)).toEqual([
      { threadId: 'chat_linbo_42', model: 'ap/gpt-6.2-sol' },
      { threadId: 'chat_linbo_42', model: 'ap/gpt-6.2-sol' },
    ]);
    const finals = markers.filter(m => m.kind === 'final').map(m => m.payload as Record<string, unknown>);
    expect(finals).toHaveLength(2);
    expect(finals[0]).toMatchObject({ turnId: 'bt-1', dispatchAttempt: 1, content: 'Reply #1: first prompt' });
    expect(finals[1]).toMatchObject({ turnId: 'bt-2', dispatchAttempt: 1, content: 'Reply #2: second prompt with image' });
  });

  it('decodes a multibyte character split across stdout chunks without replacement chars', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-linbo-utf8-'));
    tempDirs.push(dir);
    const fakeBin = join(dir, 'fake-linbo-utf8.mjs');

    // Write the `中` (E4 B8 AD) of the final JSON line with its first byte in
    // one chunk and the remaining bytes in a later chunk, forcing the runner's
    // stdout decoder to span a UTF-8 sequence boundary.
    writeFileSync(fakeBin, `#!/usr/bin/env node
const line = JSON.stringify({ type: 'turn_done', turnId: 'turn_enc', state: 'completed', text: '中文回复' });
const buf = Buffer.from(line, 'utf8');
const zhong = Buffer.from('中', 'utf8');
const idx = buf.indexOf(zhong);
const cut = idx + 1;
process.stdout.write(buf.subarray(0, cut));
setTimeout(() => process.stdout.write(Buffer.concat([buf.subarray(cut), Buffer.from('\\n')])), 40);
`, 'utf8');
    chmodSync(fakeBin, 0o755);

    const child = spawnTsScript(RUNNER_SCRIPT, [
      '--session-id', 'linbo-utf8-1',
      '--linbo-bin', fakeBin,
      '--cwd', dir,
    ], {
      env: { ...process.env, NODE_ENV: 'test' },
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    children.push(child);

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });

    const deadline = Date.now() + 15_000;
    while (!stdout.includes('Linbo CLI runner ready.') && child.exitCode === null) {
      if (Date.now() > deadline) throw new Error(`runner not ready\nstdout:\n${stdout}\nstderr:\n${stderr}`);
      await new Promise(r => setTimeout(r, 25));
    }

    const b64 = Buffer.from(JSON.stringify({ type: 'message', content: '请回复中文', replyTurnId: 'bt-enc' }), 'utf8').toString('base64');
    child.stdin.write(`::botmux-linbo:${b64}\n`);

    const markers = () => decodeOscMarkers(stdout);
    const waitFinal = async () => {
      const dl = Date.now() + 15_000;
      while (Date.now() < dl) {
        const found = markers().find(m => m.kind === 'final' && (m.payload as any)?.turnId === 'bt-enc');
        if (found) return found;
        if (child.exitCode !== null) throw new Error(`runner exited ${child.exitCode}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
        await new Promise(r => setTimeout(r, 25));
      }
      throw new Error(`timed out waiting for utf8 final\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    };

    const final = await waitFinal();
    const content = String((final.payload as any).content);
    expect(content).toBe('中文回复');
    expect(content).not.toContain('\uFFFD');
    expect((final.payload as any).errorCode).toBeUndefined();
  });

  it('emits a cancelled final on Ctrl-C, stays alive, and resumes the next turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-linbo-cancel-'));
    tempDirs.push(dir);
    const fakeBin = join(dir, 'fake-linbo-cancel.mjs');
    const logPath = join(dir, 'invocations.jsonl');
    const signalPath = join(dir, 'signals.txt');
    writeFileSync(fakeBin, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const stdin = readFileSync(0, 'utf8');
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv, stdin }) + '\\n');
if (!argv.includes('--resume')) {
  process.on('SIGINT', () => {
    appendFileSync(${JSON.stringify(signalPath)}, 'SIGINT\\n');
    // A CLI is allowed to acknowledge SIGINT with exit 0 and no terminal event.
    // The runner must still settle the user-requested stop as cancelled.
    process.exit(0);
  });
  process.stdout.write(JSON.stringify({ type: 'opened', chatId: 'chat_cancel' }) + '\\n');
  setInterval(() => {}, 1000);
} else {
  process.stdout.write(JSON.stringify({ type: 'turn_done', turnId: 'turn_after_cancel', state: 'completed', text: 'after cancel' }) + '\\n');
}
`, 'utf8');
    chmodSync(fakeBin, 0o755);

    const child = spawnTsScript(RUNNER_SCRIPT, [
      '--session-id', 'linbo-cancel-1', '--linbo-bin', fakeBin, '--cwd', dir,
    ], {
      env: { ...process.env, NODE_ENV: 'test' }, stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    children.push(child);
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    const output = () => `stdout:\n${stdout}\nstderr:\n${stderr}`;
    const finalFor = (turnId: string) => decodeOscMarkers(stdout).find(marker =>
      marker.kind === 'final' && (marker.payload as any)?.turnId === turnId);

    await waitForRunnerCondition(child, () => stdout.includes('Linbo CLI runner ready.'), 'runner ready', output);
    sendRunnerFrame(child, { type: 'message', content: 'stop this turn', replyTurnId: 'bt-cancel', replyDispatchAttempt: 1 });
    await waitForRunnerCondition(child, () => hasThreadMarker(stdout, 'chat_cancel'), 'chat_cancel thread marker', output);
    child.stdin.write('\x03');
    await waitForRunnerCondition(child, () => finalFor('bt-cancel') !== undefined, 'cancelled final', output);

    expect(finalFor('bt-cancel')?.payload).toMatchObject({
      turnId: 'bt-cancel', dispatchAttempt: 1, errorCode: 'cancelled',
    });
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    expect(readFileSync(signalPath, 'utf8')).toContain('SIGINT');

    sendRunnerFrame(child, { type: 'message', content: 'next turn', replyTurnId: 'bt-after-cancel', replyDispatchAttempt: 1 });
    await waitForRunnerCondition(child, () => finalFor('bt-after-cancel') !== undefined, 'post-cancel final', output);
    expect(finalFor('bt-after-cancel')?.payload).toMatchObject({ content: 'after cancel' });
    expect((finalFor('bt-after-cancel')?.payload as any).errorCode).toBeUndefined();
    const invocations = readJsonLines(logPath) as Array<{ argv: string[] }>;
    expect(invocations).toHaveLength(2);
    expect(invocations[1]!.argv).toEqual(['-p', '-', '--json', '--resume', 'chat_cancel']);
  });

  it('preserves a native completion consumed before Ctrl-C', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-linbo-complete-before-cancel-'));
    tempDirs.push(dir);
    const fakeBin = join(dir, 'fake-linbo-complete-before-cancel.mjs');
    writeFileSync(fakeBin, `#!/usr/bin/env node
process.on('SIGINT', () => process.exit(130));
process.stdout.write(JSON.stringify({ type: 'turn_done', turnId: 'native_complete', state: 'completed', text: 'completed answer' }) + '\\n');
// This progress line is an ordering acknowledgement: seeing it on the runner
// proves that the preceding turn_done has already been consumed.
process.stdout.write(JSON.stringify({ type: 'tool_start', tool: 'native_done_observed' }) + '\\n');
setInterval(() => {}, 1000);
`, 'utf8');
    chmodSync(fakeBin, 0o755);

    const child = spawnTsScript(RUNNER_SCRIPT, [
      '--session-id', 'linbo-complete-before-cancel-1', '--linbo-bin', fakeBin, '--cwd', dir,
    ], {
      env: { ...process.env, NODE_ENV: 'test' }, stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    children.push(child);
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    const output = () => `stdout:\n${stdout}\nstderr:\n${stderr}`;
    const completedFinal = () => decodeOscMarkers(stdout).find(marker =>
      marker.kind === 'final' && (marker.payload as any)?.turnId === 'bt-complete-before-cancel');

    await waitForRunnerCondition(child, () => stdout.includes('Linbo CLI runner ready.'), 'runner ready', output);
    sendRunnerFrame(child, { type: 'message', content: 'complete before stop', replyTurnId: 'bt-complete-before-cancel', replyDispatchAttempt: 1 });
    await waitForRunnerCondition(child, () => stdout.includes('· native_done_observed'), 'native terminal consumption', output);
    child.stdin.write('\x03');
    await waitForRunnerCondition(child, () => completedFinal() !== undefined, 'completed final', output);

    expect(completedFinal()?.payload).toMatchObject({
      nativeTurnId: 'native_complete', content: 'completed answer', turnId: 'bt-complete-before-cancel', dispatchAttempt: 1,
    });
    expect((completedFinal()?.payload as any).errorCode).toBeUndefined();
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  });

  it('force-kills a child that ignores SIGINT and still settles the stop as cancelled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-linbo-cancel-force-'));
    tempDirs.push(dir);
    const fakeBin = join(dir, 'fake-linbo-ignore-sigint.mjs');
    const pidPath = join(dir, 'child.pid');
    const signalPath = join(dir, 'signals.txt');
    writeFileSync(fakeBin, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
process.on('SIGINT', () => appendFileSync(${JSON.stringify(signalPath)}, 'SIGINT\\n'));
process.stdout.write(JSON.stringify({ type: 'opened', chatId: 'chat_force_cancel' }) + '\\n');
setInterval(() => {}, 1000);
// Bound probe lifetime even if the implementation loses its SIGKILL fallback.
setTimeout(() => process.exit(0), 15_000);
`, 'utf8');
    chmodSync(fakeBin, 0o755);

    const child = spawnTsScript(RUNNER_SCRIPT, [
      '--session-id', 'linbo-cancel-force-1', '--linbo-bin', fakeBin, '--cwd', dir,
    ], {
      env: { ...process.env, NODE_ENV: 'test' }, stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    children.push(child);
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    const output = () => `stdout:\n${stdout}\nstderr:\n${stderr}`;
    const cancelledFinal = () => decodeOscMarkers(stdout).find(marker =>
      marker.kind === 'final' && (marker.payload as any)?.turnId === 'bt-force-cancel');

    await waitForRunnerCondition(child, () => stdout.includes('Linbo CLI runner ready.'), 'runner ready', output);
    sendRunnerFrame(child, { type: 'message', content: 'ignore soft cancellation', replyTurnId: 'bt-force-cancel', replyDispatchAttempt: 1 });
    await waitForRunnerCondition(child, () => hasThreadMarker(stdout, 'chat_force_cancel'), 'chat_force_cancel thread marker', output);
    const nativePid = Number(readFileSync(pidPath, 'utf8'));
    child.stdin.write('\x03');
    try {
      // The fake exits by itself at 15s; reaching the final here therefore
      // requires the runner's earlier SIGKILL fallback, not a cooperative exit.
      await waitForRunnerCondition(child, () => cancelledFinal() !== undefined, 'forced cancelled final', output, 12_000);
      expect(cancelledFinal()?.payload).toMatchObject({ errorCode: 'cancelled' });
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
      expect(readFileSync(signalPath, 'utf8')).toContain('SIGINT');
      expect(() => process.kill(nativePid, 0)).toThrow();
    } finally {
      try {
        process.kill(nativePid, 0);
        process.kill(nativePid, 'SIGKILL');
      } catch { /* already reaped */ }
    }
  });
});

describe('Linbo P2 regressions: inline context delivery and timeout outcome', () => {
  const children: ChildProcessWithoutNullStreams[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(children.splice(0).map(child => new Promise<void>(done => {
      if (child.exitCode !== null || child.signalCode !== null) return done();
      const force = setTimeout(() => child.kill('SIGKILL'), 2_000);
      child.once('exit', () => { clearTimeout(force); done(); });
      child.kill('SIGTERM');
    })));
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const waitFor = async (cond: () => boolean, label: string, output: () => string, timeoutMs = 25_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}\n${output()}`);
      await new Promise(r => setTimeout(r, 25));
    }
  };

  const spawnRunner = (dir: string, extraArgs: string[]) => {
    const child = spawnTsScript(RUNNER_SCRIPT, [
      '--session-id', 'linbo-p2', '--linbo-bin', join(dir, 'fake.mjs'), '--cwd', dir, ...extraArgs,
    ], { env: { ...process.env, NODE_ENV: 'test' }, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    return { child, get stdout() { return stdout; }, get stderr() { return stderr; } };
  };

  const sendFrame = (child: ChildProcessWithoutNullStreams, payload: Record<string, unknown>): void => {
    const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
    child.stdin.write(`::botmux-linbo:${b64}\n`);
  };

  it('delivers the inline session envelope to the child stdin and does not claim self-injection', async () => {
    expect(createLinboAdapter('/bin/linbo').injectsSessionContext).toBeFalsy();

    const dir = mkdtempSync(join(tmpdir(), 'botmux-linbo-ctx-'));
    tempDirs.push(dir);
    const logPath = join(dir, 'calls.jsonl');
    writeFileSync(join(dir, 'fake.mjs'), `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const stdin = readFileSync(0, 'utf8');
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ stdin }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn_done', turnId: 't-ctx', state: 'completed', text: 'ok' }) + '\\n');
`, 'utf8');
    chmodSync(join(dir, 'fake.mjs'), 0o755);

    const opening = buildNewTopicPrompt(
      '请协作', 'ctx-sess-1', 'linbo', undefined,
      undefined, undefined, undefined, undefined, undefined, 'zh', undefined,
      { larkAppId: 'app-lb', chatId: 'oc_ctx' },
    );
    expect(opening).toContain('<session_id>ctx-sess-1</session_id>');

    const h = spawnRunner(dir, []);
    await waitFor(() => h.stdout.includes('Linbo CLI runner ready.'), 'ready', () => h.stdout + h.stderr);
    sendFrame(h.child, { type: 'message', content: opening, replyTurnId: 'bt-ctx' });
    await waitFor(
      () => existsSync(logPath) && readJsonLines(logPath).length > 0,
      'invocation',
      () => h.stdout + h.stderr,
    );
    const calls = readJsonLines(logPath) as Array<{ stdin: string }>;
    expect(calls[0]!.stdin).toContain('<session_id>ctx-sess-1</session_id>');
  });

  it('classifies a SIGTERM->exit0 timeout with no native terminal as failure, not success', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-linbo-to0-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'fake.mjs'), `#!/usr/bin/env node
process.on('SIGTERM', () => process.exit(0));
process.stdout.write(JSON.stringify({ type: 'opened', chatId: 'chat_to0' }) + '\\n');
setInterval(() => {}, 1000);
`, 'utf8');
    chmodSync(join(dir, 'fake.mjs'), 0o755);

    const h = spawnRunner(dir, ['--turn-timeout-ms', '10000']);
    await waitFor(() => h.stdout.includes('Linbo CLI runner ready.'), 'ready', () => h.stdout + h.stderr);
    sendFrame(h.child, { type: 'message', content: 'slow', replyTurnId: 'bt-to0' });
    await waitFor(
      () => decodeOscMarkers(h.stdout).some(m => m.kind === 'final' && (m.payload as any)?.turnId === 'bt-to0'),
      'timeout final', () => h.stdout + h.stderr, 25_000,
    );
    const fin = decodeOscMarkers(h.stdout).find(m => m.kind === 'final' && (m.payload as any)?.turnId === 'bt-to0')!;
    expect((fin.payload as any).errorCode).toBe('execution_failed');
    expect(String((fin.payload as any).content)).toMatch(/timed out/);
    expect(h.child.exitCode).toBeNull();
  });

  it('keeps a timeout failure even when SIGTERM unwinds into a late cancelled event', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-linbo-toc-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'fake.mjs'), `#!/usr/bin/env node
process.on('SIGTERM', () => {
  process.stdout.write(JSON.stringify({ type: 'turn_done', turnId: 'td', state: 'cancelled' }) + '\\n');
  process.exit(0);
});
process.stdout.write(JSON.stringify({ type: 'opened', chatId: 'chat_toc' }) + '\\n');
setInterval(() => {}, 1000);
`, 'utf8');
    chmodSync(join(dir, 'fake.mjs'), 0o755);

    const h = spawnRunner(dir, ['--turn-timeout-ms', '10000']);
    await waitFor(() => h.stdout.includes('Linbo CLI runner ready.'), 'ready', () => h.stdout + h.stderr);
    sendFrame(h.child, { type: 'message', content: 'slow cancel', replyTurnId: 'bt-toc' });
    await waitFor(
      () => decodeOscMarkers(h.stdout).some(m => m.kind === 'final' && (m.payload as any)?.turnId === 'bt-toc'),
      'timeout final', () => h.stdout + h.stderr, 25_000,
    );
    const fin = decodeOscMarkers(h.stdout).find(m => m.kind === 'final' && (m.payload as any)?.turnId === 'bt-toc')!;
    expect((fin.payload as any).errorCode).toBe('execution_failed');
    expect((fin.payload as any).errorCode).not.toBe('cancelled');
  });
});
