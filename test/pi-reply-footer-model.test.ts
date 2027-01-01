/**
 * Regression tests for Pi reply-card footer model display under default legacy
 * mode (`replyCardMode` unset, `disableStreamingCard: true` final-only cards),
 * mid-session model switching, `replyFooterModel` / `replyFooterEnabled`
 * toggles, and early `botmux send --response-kind final` snapshot reads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonSession } from '../src/core/types.js';
import { CodexBridgeQueue, resolveStructuredBridgeReplyRuntime } from '../src/services/codex-bridge-queue.js';
import { drainPiTranscript, resetPiPendingTurnState } from '../src/services/pi-transcript.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';

const TEST_ROOT = join(tmpdir(), `botmux-pi-footer-model-${process.pid}`);
const SESSION_UUID = '5d2875b4-41d7-4f08-9fd2-5c4fd8e47b3c';

let currentBotConfig: Record<string, unknown> = {};
let currentTranscriptPath: string | null = null;

vi.mock('../src/bot-registry.js', () => ({
  resolveUsageDisplay: () => 'off',
  resolveCostDisplay: () => 'off',
  DEFAULT_COST_DISPLAY: 'off',
  getBot: () => ({ config: currentBotConfig }),
}));

vi.mock('../src/services/transcript-resolver.js', () => ({
  cliSupportsNativeUsage: () => true,
  traexHomeFromSpawn: () => undefined,
  resolveSessionTranscriptPath: () => (currentTranscriptPath ? { path: currentTranscriptPath } : null),
}));

const { getDaemonReplyCardRenderSnapshot } = await import('../src/core/worker-pool.js');

function makePiSession(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    larkAppId: 'cli_pi_legacy_test',
    chatId: 'oc_pi_test',
    workingDir: '/tmp/pi-work',
    workerGeneration: 1,
    session: {
      sessionId: 'sess-pi-legacy-1',
      cliId: 'pi',
      cliSessionId: SESSION_UUID,
      status: 'active',
      workingDir: '/tmp/pi-work',
      workerGeneration: 1,
    },
    ...overrides,
  } as unknown as DaemonSession;
}

function writePiJsonl(records: object[]): string {
  const dir = join(TEST_ROOT, 'sessions');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `2026-10-20T01-00-00-000Z_${SESSION_UUID}.jsonl`);
  writeFileSync(path, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  return path;
}

function renderLegacyFinalCard(
  ds: DaemonSession,
  snapshotOptions: Parameters<typeof getDaemonReplyCardRenderSnapshot>[1],
  markdown: string,
): string {
  const renderSnapshot = getDaemonReplyCardRenderSnapshot(ds, snapshotOptions, 'pi');
  return buildCanonicalFinalReplyCard({
    markdown,
    recipientOpenId: 'ou_requester_1',
    brand: 'botmux',
    locale: 'zh',
    usage: renderSnapshot.usage,
    presentation: renderSnapshot,
  });
}

describe('Pi reply-card footer model in legacy final-only mode', () => {
  beforeEach(() => {
    rmSync(TEST_ROOT, { recursive: true, force: true });
    resetPiPendingTurnState();
    currentTranscriptPath = null;
    currentBotConfig = {
      cliId: 'pi',
      disableStreamingCard: true,
      replyFooterEnabled: true,
      replyFooterModel: true,
    };
  });

  afterEach(() => {
    rmSync(TEST_ROOT, { recursive: true, force: true });
    resetPiPendingTurnState();
  });

  it('renders each turn’s actual assistant.message.model across mid-session model switches and retries', () => {
    const transcriptPath = writePiJsonl([
      { type: 'session', version: 1, id: SESSION_UUID, timestamp: '2026-10-20T01:00:00.000Z', cwd: '/tmp/pi-work' },
      { type: 'model_change', timestamp: '2026-10-20T01:00:01.000Z', provider: 'relay', modelId: 'deepseek-4.1-flash' },
      { type: 'message', timestamp: '2026-10-20T01:00:05.000Z', message: { role: 'user', content: [{ type: 'text', text: 'first prompt' }] } },
      {
        type: 'message',
        timestamp: '2026-10-20T01:00:08.000Z',
        message: { role: 'assistant', provider: 'relay', model: 'deepseek-4.1-flash', content: [{ type: 'text', text: 'first reply' }], stopReason: 'stop' },
      },
      { type: 'model_change', timestamp: '2026-10-20T01:01:00.000Z', provider: 'relay', modelId: 'claude-sonnet-4-6' },
      { type: 'message', timestamp: '2026-10-20T01:01:05.000Z', message: { role: 'user', content: [{ type: 'text', text: 'second prompt' }] } },
      {
        type: 'message',
        timestamp: '2026-10-20T01:01:08.000Z',
        message: { role: 'assistant', provider: 'relay', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'second reply' }], stopReason: 'stop' },
      },
    ]);
    currentTranscriptPath = transcriptPath;

    const queue = new CodexBridgeQueue();
    queue.mark('om_turn_1', 'first prompt', Date.parse('2026-10-20T01:00:04.000Z'));
    queue.mark('om_turn_2', 'second prompt', Date.parse('2026-10-20T01:01:04.000Z'));
    const drained = drainPiTranscript(transcriptPath, 0);
    queue.ingest(drained.events);
    const ready = queue.drainEmittable();
    expect(ready).toHaveLength(2);

    // Even after the daemon's live activeModel has advanced to turn 2's model,
    // turn 1's legacy final card still renders turn 1's actual replyModel.
    const ds = makePiSession({ activeModel: drained.latestModel });
    const rt1 = resolveStructuredBridgeReplyRuntime(ready[0]!, { adoptMode: false, cliId: 'pi' });
    const rt2 = resolveStructuredBridgeReplyRuntime(ready[1]!, { adoptMode: false, cliId: 'pi' });

    const card1 = renderLegacyFinalCard(ds, {
      turnId: ready[0]!.turnId,
      finalTiming: { durationMs: 2900 },
      ...rt1,
    }, ready[0]!.finalText!);
    const card2 = renderLegacyFinalCard(ds, {
      turnId: ready[1]!.turnId,
      finalTiming: { durationMs: 3100 },
      ...rt2,
    }, ready[1]!.finalText!);

    expect(card1).toContain('**deepseek-4.1-flash**');
    expect(card1).not.toContain('claude-sonnet-4-6');
    expect(card2).toContain('**claude-sonnet-4-6**');
    expect(card2).not.toContain('deepseek-4.1-flash');
  });

  it('respects replyFooterModel and replyFooterEnabled toggles in legacy final-only mode', () => {
    const ds = makePiSession();

    currentBotConfig = { cliId: 'pi', disableStreamingCard: true, replyFooterEnabled: true, replyFooterModel: true };
    const shown = renderLegacyFinalCard(ds, {
      turnId: 'om_toggle',
      finalTiming: { durationMs: 1200 },
      replyModel: 'deepseek-4.1-flash',
    }, 'hello');
    expect(shown).toContain('**deepseek-4.1-flash**');

    currentBotConfig = { cliId: 'pi', disableStreamingCard: true, replyFooterEnabled: true, replyFooterModel: false };
    const modelHidden = renderLegacyFinalCard(ds, {
      turnId: 'om_toggle',
      finalTiming: { durationMs: 1200 },
      replyModel: 'deepseek-4.1-flash',
    }, 'hello');
    expect(modelHidden).not.toContain('deepseek-4.1-flash');
    expect(modelHidden).toContain('ou_requester_1');

    currentBotConfig = { cliId: 'pi', disableStreamingCard: true, replyFooterEnabled: false, replyFooterModel: true };
    const footerHidden = renderLegacyFinalCard(ds, {
      turnId: 'om_toggle',
      finalTiming: { durationMs: 1200 },
      replyModel: 'deepseek-4.1-flash',
    }, 'hello');
    expect(footerHidden).not.toContain('deepseek-4.1-flash');
  });

  it('resolves the current turn model for early `botmux send --response-kind final` before worker active_runtime catches up', () => {
    const transcriptPath = writePiJsonl([
      { type: 'session', version: 1, id: SESSION_UUID, timestamp: '2026-10-20T01:00:00.000Z', cwd: '/tmp/pi-work' },
      { type: 'model_change', timestamp: '2026-10-20T01:00:01.000Z', provider: 'relay', modelId: 'deepseek-4.1-flash' },
      { type: 'message', timestamp: '2026-10-20T01:00:05.000Z', message: { role: 'user', content: [{ type: 'text', text: 'round 1' }] } },
      {
        type: 'message',
        timestamp: '2026-10-20T01:00:08.000Z',
        message: { role: 'assistant', provider: 'relay', model: 'deepseek-4.1-flash', content: [{ type: 'text', text: 'done 1' }], stopReason: 'stop' },
      },
    ]);
    currentTranscriptPath = transcriptPath;

    // Turn 2 switches models and runs `botmux send --response-kind final` inside
    // a mid-turn bash toolCall BEFORE any terminal assistant record exists and
    // BEFORE the worker poller updates ds.activeModel.
    appendFileSync(transcriptPath, [
      JSON.stringify({ type: 'model_change', timestamp: '2026-10-20T01:02:00.000Z', provider: 'relay', modelId: 'gpt-6.2-sol' }),
      JSON.stringify({ type: 'message', timestamp: '2026-10-20T01:02:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'round 2' }] } }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-10-20T01:02:02.000Z',
        message: {
          role: 'assistant',
          provider: 'relay',
          model: 'gpt-6.2-sol',
          content: [{ type: 'toolCall', name: 'bash', arguments: { command: 'botmux send --response-kind final "early final"' } }],
          stopReason: 'toolUse',
        },
      }),
    ].join('\n') + '\n');

    const ds = makePiSession({ activeModel: 'deepseek-4.1-flash', statuslineActiveModelStale: true });
    const earlyCard = renderLegacyFinalCard(ds, { turnId: 'om_turn_2', finalSend: true }, 'early final');
    expect(earlyCard).toContain('**gpt-6.2-sol**');
    expect(earlyCard).not.toContain('deepseek-4.1-flash');

    // The stale-statusline gate stays closed for ordinary renders; only an
    // explicit early final send is allowed to read the tail across that fence.
    const staleOrdinarySnapshot = getDaemonReplyCardRenderSnapshot(ds, { turnId: 'om_turn_2' }, 'pi');
    expect(staleOrdinarySnapshot.usage.model).toBe('deepseek-4.1-flash');

    // Toggling replyFooterModel off hides the model on the early final card too.
    currentBotConfig = { cliId: 'pi', disableStreamingCard: true, replyFooterEnabled: true, replyFooterModel: false };
    const hiddenEarlyCard = renderLegacyFinalCard(ds, { turnId: 'om_turn_2', finalSend: true }, 'early final');
    expect(hiddenEarlyCard).not.toContain('gpt-6.2-sol');
  });

  it('applies bot modelDisplayNames to Pi replyModel and clears stale labels after model switch', () => {
    currentBotConfig = {
      cliId: 'pi',
      disableStreamingCard: true,
      replyFooterEnabled: true,
      replyFooterModel: true,
      modelDisplayNames: { 'deepseek-4.1-flash': 'DeepSeek Flash' },
    };
    const ds = makePiSession({ activeModel: 'deepseek-4.1-flash' });

    const mappedCard = renderLegacyFinalCard(ds, {
      turnId: 'om_mapped_1',
      finalTiming: { durationMs: 1000 },
      replyModel: 'deepseek-4.1-flash',
    }, 'turn 1');
    expect(mappedCard).toContain('**DeepSeek Flash**');

    const unmappedCard = renderLegacyFinalCard(ds, {
      turnId: 'om_mapped_2',
      finalTiming: { durationMs: 1000 },
      replyModel: 'gpt-6.2-sol',
    }, 'turn 2');
    expect(unmappedCard).toContain('**gpt-6.2-sol**');
    expect(unmappedCard).not.toContain('DeepSeek');
  });

  it('never reads host transcripts for remote-runner Pi sessions', () => {
    currentTranscriptPath = writePiJsonl([
      { type: 'model_change', timestamp: '2026-10-20T01:00:01.000Z', provider: 'relay', modelId: 'host-local-model' },
    ]);
    const ds = makePiSession({
      initConfig: { backendType: 'remote-runner' } as unknown as DaemonSession['initConfig'],
    });
    const snapshot = getDaemonReplyCardRenderSnapshot(ds, { turnId: 'om_remote', finalSend: true }, 'pi');
    expect(snapshot.usage.model).toBeUndefined();
  });
});
