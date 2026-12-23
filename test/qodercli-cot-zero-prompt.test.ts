import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isCodexAppCliId } from '../src/adapters/cli/types.js';
import { resolveCodexAppFinalTurnIdentity } from '../src/adapters/cli/codex-app-turn.js';
import { normalizeFinalUsage } from '../src/services/codex-app-runner-protocol.js';
import { bridgePostText } from '../src/services/bridge-fallback-gate.js';
import { runnerFinalOutcome, appRunnerSilenceDisposition } from '../src/services/runner-final-outcome.js';
import { isNativeGatewayCoreProcess } from '../src/core/runtime-mode.js';
import { InflightInputTracker } from '../src/core/inflight-input-tracker.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { MinimaxFinalReceiver, writeMinimaxFinal } from '../src/services/minimax-final-control.js';
import { RunnerControlDecoder, RunnerControlWriter } from '../src/adapters/cli/runner-control-channel.js';
import { normalizeDshCotMarker } from '../src/services/dsh-cot.js';
import { normalizeAtomcodeCotMarker } from '../src/services/atomcode-cot.js';
import {
  QoderCotCollector,
  batchQoderCotEntries,
  normalizeQoderCotMarker,
} from '../src/services/qoder-cot.js';
import {
  ONCALL_HOST_VIEW_TRANSCRIPT_CLI_IDS,
  SCRATCH_HOST_VIEW_TRANSCRIPT_CLI_IDS,
  supportsTranscriptReplyDeliveryForBot,
  supportsZeroPromptInjection,
  zeroPromptInjectionUnsupportedReason,
} from '../src/core/zero-prompt-support.js';
import {
  supportsTranscriptReplyDelivery,
  supportsZeroPromptStructuredBridge,
} from '../src/services/structured-bridge-clis.js';
import { botConfigInvariantError } from '../src/services/bot-config-invariants.js';
import { resolveSkillInjectionSupport, shouldInstallGlobalSkills } from '../src/skills/injection-mode.js';
import { createQodercliAdapter, resolveQoderSkillsDir } from '../src/adapters/cli/qodercli.js';
import { prepareCliPluginGeneration } from '../src/core/plugins/cli-generation.js';
import { GOAL_ENV } from '../src/workflows/v3/contract.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'botmux-qoder-cot-zp-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('worker qodercli cot attribution, OSC dispatch, and pre-final flush', () => {
  const entries = [
    { kind: 'thinking' as const, text: '先查看目标文件。' },
    { kind: 'tool_call' as const, id: 'tc-1', name: 'edit_file', args: '{"path":"src/app.ts"}', subject: 'src/app.ts' },
    { kind: 'tool_result' as const, id: 'tc-1', result: 'edit src/app.ts (+1/-1)' },
  ];

  function makeWorker(cliId = 'qodercli') {
    const order: string[] = [];
    const send = vi.fn((msg: { type: string }) => { order.push(`send:${msg.type}`); });
    const flushThinkingUpdate = vi.fn(() => { order.push('flushThinkingUpdate'); });
    const emittedTurnTerminals = new TurnTerminalDeduper();
    const scope = {
      sessionId: 'sess-qoder-1',
      lastInitConfig: { cliId },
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
      inflightInputs: new InflightInputTracker(),
      emittedTurnTerminals,
      currentBotmuxTurnId: 'om_qoder_turn_1' as string | null,
      currentBotmuxDispatchAttempt: 1,
      thinkingTurn: { turnId: 'om_qoder_turn_1', dispatchAttempt: 1 },
      flushThinkingUpdate,
      observeCotEntries: vi.fn(),
      rejectCodexAppControlMarker: vi.fn(),
      send,
      emitTurnTerminal: vi.fn(() => { order.push('emitTurnTerminal'); }),
      log: vi.fn(),
      cliName: () => cliId,
    };
    return {
      scope,
      order,
      emittedTurnTerminals,
      marker: loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
        'handleTrustedCodexAppMarker',
        scope,
      ),
    };
  }

  it('attributes matching qodercli cot frames and drops mismatched, idle, already-terminated, or malformed frames', async () => {
    const worker = makeWorker('qodercli');
    expect(await worker.marker('cot', { entries, turnId: 'om_qoder_turn_1', dispatchAttempt: 1 })).toBe(true);
    expect(worker.scope.observeCotEntries).toHaveBeenCalledWith(entries, {
      turnId: 'om_qoder_turn_1',
      dispatchAttempt: 1,
    });

    // Stale turnId or dispatchAttempt is dropped cleanly without leaking into the active turn.
    worker.scope.observeCotEntries.mockClear();
    expect(await worker.marker('cot', { entries, turnId: 'om_old_turn', dispatchAttempt: 1 })).toBe(true);
    expect(await worker.marker('cot', { entries, turnId: 'om_qoder_turn_1', dispatchAttempt: 2 })).toBe(true);
    expect(worker.scope.observeCotEntries).not.toHaveBeenCalled();

    // No active turn drops CoT silently.
    worker.scope.currentBotmuxTurnId = null;
    expect(await worker.marker('cot', { entries })).toBe(true);
    expect(worker.scope.observeCotEntries).not.toHaveBeenCalled();
    worker.scope.currentBotmuxTurnId = 'om_qoder_turn_1';

    // Already-terminated turn drops late CoT frames.
    worker.emittedTurnTerminals.claim('sess-qoder-1', 'om_qoder_turn_1', 1, 'cancelled');
    expect(await worker.marker('cot', { entries, turnId: 'om_qoder_turn_1', dispatchAttempt: 1 })).toBe(true);
    expect(worker.scope.observeCotEntries).not.toHaveBeenCalled();

    // Malformed frame is consumed and logged without tripping codex-app rejection.
    expect(await worker.marker('cot', { entries: [], unexpected: true })).toBe(true);
    expect(worker.scope.log).toHaveBeenCalled();
    expect(worker.scope.rejectCodexAppControlMarker).not.toHaveBeenCalled();
  });

  it('flushes qodercli thinking_update strictly before final_output and skips flush on cancelled turns', async () => {
    const okWorker = makeWorker('qodercli');
    expect(await okWorker.marker('final', { content: '已完成', turnId: 'om_qoder_turn_1', dispatchAttempt: 1 })).toBe(true);
    expect(okWorker.scope.flushThinkingUpdate).toHaveBeenCalledWith(true);
    expect(okWorker.order).toEqual(['flushThinkingUpdate', 'send:final_output', 'emitTurnTerminal']);

    const cancelledWorker = makeWorker('qodercli');
    expect(await cancelledWorker.marker('final', {
      content: 'Qoder CLI 本轮执行已中断。',
      errorCode: 'cancelled',
      turnId: 'om_qoder_turn_1',
      dispatchAttempt: 1,
    })).toBe(true);
    expect(cancelledWorker.scope.flushThinkingUpdate).not.toHaveBeenCalled();
  });

  it('routes batched QoderCotCollector markers alongside MinimaxFinalReceiver for inline and >3MB chunked finals', () => {
    const collector = new QoderCotCollector();
    const gen = collector.beginTurn();
    const collected = [
      ...collector.observe({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: '先检查代码改动。' },
      }, gen),
      ...collector.observe({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-edit',
        title: 'Edit',
        kind: 'edit',
        status: 'in_progress',
        _meta: { qoder: { toolName: 'edit_file' } },
        rawInput: { file_path: 'src/index.ts' },
      }, gen),
      ...collector.observe({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-edit',
        status: 'completed',
        content: [{ type: 'diff', path: 'src/index.ts', oldText: 'a\nb\n', newText: 'a\nc\nd\n' }],
      }, gen),
      ...collector.observe({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '绝不能泄露进 CoT 的最终答复' },
      }, gen),
      ...collector.flush(gen),
    ];

    const envelope = { turnId: 'om_qoder_turn_1', dispatchAttempt: 1 };
    const batches = batchQoderCotEntries(collected, envelope);
    expect(batches.length).toBeGreaterThan(0);

    const observedCot: unknown[] = [];
    const deliveredFinals: Array<Record<string, unknown>> = [];
    const receiver = new MinimaxFinalReceiver(payload => { deliveredFinals.push(payload); });
    const decoder = new RunnerControlDecoder();
    let stream = '';
    const writer = new RunnerControlWriter(chunk => { stream += chunk; });

    for (const batch of batches) {
      writer.marker('cot', { entries: batch, ...envelope });
    }
    writeMinimaxFinal(writer, { content: 'Q'.repeat(3_200_000), ...envelope });

    decoder.push(stream, true, body => {
      const sep = body.indexOf(':');
      const kind = body.slice(0, sep);
      const payload = JSON.parse(Buffer.from(body.slice(sep + 1), 'base64').toString('utf8'));
      if (receiver.accept(kind, payload, envelope)) return;
      if (kind === 'cot') {
        const normalized = normalizeQoderCotMarker('qodercli', payload);
        if (normalized) observedCot.push(normalized);
      }
    });

    const flatEntries = (observedCot as Array<{ entries: Array<{ kind: string; text?: string; name?: string; result?: string }> }>)
      .flatMap(m => m.entries);
    expect(flatEntries).toEqual([
      { kind: 'thinking', text: '先检查代码改动。' },
      { kind: 'tool_call', id: 'tc-edit', name: 'edit_file', args: '{"file_path":"src/index.ts"}', subject: 'src/index.ts' },
      { kind: 'tool_result', id: 'tc-edit', result: 'edit src/index.ts (+2/-1)' },
    ]);
    expect(flatEntries.some(e => e.kind === 'text')).toBe(false);
    expect(deliveredFinals).toHaveLength(1);
    expect((deliveredFinals[0]!.content as string).length).toBe(3_200_000);
  });
});

describe('qodercli transcript auto-delivery and zero-prompt capability', () => {
  it('enables transcript delivery and zero-prompt across unsandboxed, oncall, and scratch sandboxes', () => {
    expect(supportsTranscriptReplyDelivery('qodercli')).toBe(true);
    expect(supportsZeroPromptStructuredBridge('qodercli')).toBe(false);
    expect(ONCALL_HOST_VIEW_TRANSCRIPT_CLI_IDS.has('qodercli')).toBe(true);
    expect(SCRATCH_HOST_VIEW_TRANSCRIPT_CLI_IDS.has('qodercli')).toBe(true);

    expect(supportsTranscriptReplyDeliveryForBot('qodercli')).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot('qodercli', { sandbox: false })).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot('qodercli', { sandbox: 'off' })).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot('qodercli', { sandbox: true })).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot('qodercli', { sandbox: 'oncall' })).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot('qodercli', { sandbox: 'scratch' })).toBe(true);

    expect(supportsZeroPromptInjection('qodercli')).toBe(true);
    expect(supportsZeroPromptInjection('qodercli', { backendType: 'tmux', sandbox: 'oncall' })).toBe(true);
    expect(supportsZeroPromptInjection('qodercli', { backendType: 'tmux', sandbox: 'scratch' })).toBe(true);
    expect(supportsZeroPromptInjection('qodercli', { backendType: 'zmx', sandbox: 'scratch' })).toBe(true);
    expect(zeroPromptInjectionUnsupportedReason('qodercli', { backendType: 'tmux', sandbox: 'scratch' })).toBeNull();
    expect(zeroPromptInjectionUnsupportedReason('qodercli', { backendType: 'riff' })).toBe('backend_unsupported');

    expect(botConfigInvariantError({
      cliId: 'qodercli',
      replyDelivery: 'transcript',
      sandbox: 'scratch',
    })).toBeUndefined();
    expect(botConfigInvariantError({
      cliId: 'qodercli',
      promptInjection: 'none',
      sandbox: 'scratch',
    })).toBeUndefined();

    expect(resolveSkillInjectionSupport('qodercli')).toBe('global');
  });

  it('resolves env-aware skills dir and rejects leaked global botmux skills in zero-prompt mode', () => {
    const root = makeTempDir();
    const ambientHome = join(root, 'ambient-home');
    const ambientSkills = join(ambientHome, '.qoder', 'skills', 'botmux-send');
    mkdirSync(ambientSkills, { recursive: true });
    writeFileSync(join(ambientSkills, 'SKILL.md'), '# leaked botmux skill\n');

    const isolatedParentReal = join(root, 'isolated-parent-real');
    const isolatedParentLink = join(root, 'isolated-parent-link');
    const isolatedReal = join(isolatedParentReal, 'qoder');
    const isolatedLink = join(isolatedParentLink, 'qoder');
    const userSkillDir = join(isolatedReal, 'skills', 'my-custom-skill');
    mkdirSync(userSkillDir, { recursive: true });
    writeFileSync(join(userSkillDir, 'SKILL.md'), '# user skill\n');
    symlinkSync(isolatedParentReal, isolatedParentLink);

    const dirtyIsolated = join(root, 'dirty-isolated');
    const dirtyBotmuxSkill = join(dirtyIsolated, 'skills', 'botmux-schedule');
    mkdirSync(dirtyBotmuxSkill, { recursive: true });
    writeFileSync(join(dirtyBotmuxSkill, 'SKILL.md'), '# leaked skill in isolated dir\n');

    vi.stubEnv('HOME', ambientHome);
    vi.stubEnv('QODER_CONFIG_DIR', '');

    const adapter = createQodercliAdapter('/bin/true');
    expect(adapter.resolveSkillsDir?.({})).toBe(join(realpathSync(join(ambientHome, '.qoder')), 'skills'));
    expect(adapter.resolveSkillsDir?.({ env: { QODER_CONFIG_DIR: isolatedLink } }))
      .toBe(join(realpathSync(isolatedReal), 'skills'));
    expect(adapter.resolveSkillsDir?.({ baseEnv: { HOME: isolatedParentReal, QODER_CONFIG_DIR: isolatedLink } }))
      .toBe(join(realpathSync(isolatedReal), 'skills'));
    expect(resolveQoderSkillsDir({ QODER_CONFIG_DIR: isolatedLink }, ['QODER_CONFIG_DIR']))
      .toBe(join(realpathSync(isolatedReal), 'skills'));

    // Default ambient home has a leaked botmux-send skill -> zero-prompt buildArgs must throw.
    expect(() => adapter.buildArgs({
      sessionId: 'sess-dirty-ambient',
      resume: false,
      promptInjection: 'none',
    })).toThrow(/零注入无法使用全局 botmux 技能目录/);

    // Isolated QODER_CONFIG_DIR with a leaked botmux-* skill -> must throw.
    expect(() => adapter.buildArgs({
      sessionId: 'sess-dirty-isolated',
      resume: false,
      promptInjection: 'none',
      env: { QODER_CONFIG_DIR: dirtyIsolated },
    })).toThrow(/零注入无法使用全局 botmux 技能目录/);

    // Isolated QODER_CONFIG_DIR containing ONLY user skills succeeds even though ambient home is dirty,
    // and omits both --append-system-prompt and --plugin-dir.
    const cleanArgs = adapter.buildArgs({
      sessionId: 'sess-clean-isolated',
      resume: false,
      workingDir: root,
      botName: 'TestBot',
      promptInjection: 'none',
      skillPluginDir: join(root, 'plugins'),
      env: { QODER_CONFIG_DIR: isolatedLink },
    });
    expect(cleanArgs).not.toContain('--append-system-prompt');
    expect(cleanArgs).not.toContain('--plugin-dir');
    expect(cleanArgs[cleanArgs.indexOf('--config-dir') + 1]).toBe(realpathSync(isolatedReal));

    // prepareCliPluginGeneration also respects resolved skillsDir in zero-prompt mode.
    const dataDir = join(root, 'botmux-data');
    mkdirSync(dataDir, { recursive: true });
    expect(() => prepareCliPluginGeneration({
      sessionId: 'sess-gen-dirty',
      bot: { larkAppId: 'cli_test', name: 'TestBot' },
      dataDir,
      cliId: 'qodercli',
      adapter,
      skillsDir: adapter.resolveSkillsDir?.({ env: { QODER_CONFIG_DIR: dirtyIsolated } }),
      workingDir: root,
      prompt: 'hi',
      replacesPriorGeneration: false,
      promptInjection: 'none',
    })).toThrow(/零注入无法使用全局 botmux 技能目录/);

    const cleanGen = prepareCliPluginGeneration({
      sessionId: 'sess-gen-clean',
      bot: { larkAppId: 'cli_test', name: 'TestBot' },
      dataDir,
      cliId: 'qodercli',
      adapter,
      skillsDir: adapter.resolveSkillsDir?.({ env: { QODER_CONFIG_DIR: isolatedLink } }),
      workingDir: root,
      prompt: 'raw user prompt',
      replacesPriorGeneration: false,
      promptInjection: 'none',
    });
    expect(cleanGen.prompt).toBe('raw user prompt');
    expect(cleanGen.skillPluginDir).toBeUndefined();
    expect(cleanGen.skillCatalog).toBeUndefined();

    // envUnset removes inherited QODER_CONFIG_DIR:
    // 1) Removing a clean inherited QODER_CONFIG_DIR falls back to dirty ambientHome/.qoder -> must throw.
    vi.stubEnv('QODER_CONFIG_DIR', isolatedLink);
    expect(resolveQoderSkillsDir(undefined, ['QODER_CONFIG_DIR']))
      .toBe(join(realpathSync(join(ambientHome, '.qoder')), 'skills'));
    expect(() => adapter.buildArgs({
      sessionId: 'sess-unset-to-dirty-home',
      resume: false,
      promptInjection: 'none',
      envUnset: ['QODER_CONFIG_DIR'],
    })).toThrow(/零注入无法使用全局 botmux 技能目录/);

    // 2) Removing a dirty inherited QODER_CONFIG_DIR falls back to a clean ambientHome/.qoder -> succeeds.
    const cleanHome = join(root, 'clean-home');
    mkdirSync(join(cleanHome, '.qoder', 'skills'), { recursive: true });
    vi.stubEnv('HOME', cleanHome);
    vi.stubEnv('QODER_CONFIG_DIR', dirtyIsolated);
    const unsetToCleanArgs = adapter.buildArgs({
      sessionId: 'sess-unset-to-clean-home',
      resume: false,
      promptInjection: 'none',
      envUnset: ['QODER_CONFIG_DIR'],
    });
    expect(unsetToCleanArgs).not.toContain('--append-system-prompt');
    expect(unsetToCleanArgs).not.toContain('--plugin-dir');
    expect(unsetToCleanArgs[unsetToCleanArgs.indexOf('--config-dir') + 1])
      .toBe(realpathSync(join(cleanHome, '.qoder')));
  });

  it('keeps send wording under GOAL_ENV.V3_MARKER even when replyDelivery is transcript, and matches symlinked QODER_CONFIG_DIR in shouldInstallGlobalSkills', () => {
    const root = makeTempDir();
    const qoderParentReal = join(root, 'qoder-parent-real');
    const qoderParentLink = join(root, 'qoder-parent-link');
    const isolatedReal = join(qoderParentReal, 'qoder');
    const isolatedLink = join(qoderParentLink, 'qoder');
    mkdirSync(isolatedReal, { recursive: true });
    symlinkSync(qoderParentReal, qoderParentLink);

    const adapter = createQodercliAdapter('/bin/true');
    const transcriptArgs = adapter.buildArgs({
      sessionId: 'sess-transcript-normal',
      resume: false,
      workingDir: root,
      botName: 'TestBot',
      replyDelivery: 'transcript',
      env: { QODER_CONFIG_DIR: isolatedLink },
    });
    const normalPrompt = transcriptArgs[transcriptArgs.indexOf('--append-system-prompt') + 1] ?? '';
    expect(normalPrompt).toContain('自动转发');

    vi.stubEnv(GOAL_ENV.V3_MARKER, '1');
    const v3Args = adapter.buildArgs({
      sessionId: 'sess-transcript-v3',
      resume: false,
      workingDir: root,
      botName: 'TestBot',
      replyDelivery: 'transcript',
      env: { QODER_CONFIG_DIR: isolatedLink },
    });
    const v3Prompt = v3Args[v3Args.indexOf('--append-system-prompt') + 1] ?? '';
    expect(v3Prompt).not.toContain('自动转发');
    expect(v3Prompt).toContain('botmux send');

    // shouldInstallGlobalSkills matches symlinked QODER_CONFIG_DIR against canonicalized resolveSkillsDir,
    // while ignoring promptInjection: 'none' bots.
    const botsConfigPath = join(root, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', botsConfigPath);
    writeFileSync(botsConfigPath, JSON.stringify([
      {
        larkAppId: 'cli_zp',
        larkAppSecret: 'secret',
        name: 'ZeroPromptBot',
        cliId: 'qodercli',
        promptInjection: 'none',
        skillInjection: 'global',
        env: { QODER_CONFIG_DIR: isolatedLink },
      },
    ]));
    expect(shouldInstallGlobalSkills(join(isolatedLink, 'skills'))).toBe(false);

    writeFileSync(botsConfigPath, JSON.stringify([
      {
        larkAppId: 'cli_global',
        larkAppSecret: 'secret',
        name: 'GlobalBot',
        cliId: 'qodercli',
        skillInjection: 'global',
        env: { QODER_CONFIG_DIR: isolatedReal },
      },
    ]));
    expect(shouldInstallGlobalSkills(join(isolatedLink, 'skills'))).toBe(true);
    expect(shouldInstallGlobalSkills(join(isolatedReal, 'skills'))).toBe(true);
  });
});
