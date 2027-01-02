/**
 * Regression tests for Pi reply-card footer model display under default legacy
 * mode (`replyCardMode` unset, `disableStreamingCard: true` final-only cards),
 * mid-session model switching, `replyFooterModel` / `replyFooterEnabled`
 * toggles, and early `botmux send --response-kind final` snapshot reads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonSession } from '../src/core/types.js';
import { CodexBridgeQueue, resolveStructuredBridgeReplyRuntime } from '../src/services/codex-bridge-queue.js';
import { drainPiTranscript, resetPiPendingTurnState } from '../src/services/pi-transcript.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';
import { publishObservedTurnNativeAnchor, rememberTurnNativeSessionId, rememberTurnNativeTurnId } from '../src/core/turn-native-anchor.js';

const TEST_ROOT = join(tmpdir(), `botmux-pi-footer-model-${process.pid}`);
const SESSION_UUID = '5d2875b4-41d7-4f08-9fd2-5c4fd8e47b3c';

let currentBotConfig: Record<string, unknown> = {};
let currentTranscriptPath: string | null = null;
let currentTranscriptRoot: string | undefined;

vi.mock('../src/bot-registry.js', () => ({
  resolveUsageDisplay: () => 'off',
  resolveCostDisplay: () => 'off',
  DEFAULT_COST_DISPLAY: 'off',
  getBot: () => ({ config: currentBotConfig }),
}));

vi.mock('../src/services/transcript-resolver.js', () => ({
  cliSupportsNativeUsage: () => true,
  traexHomeFromSpawn: () => undefined,
  resolveSessionTranscriptPath: () => (currentTranscriptPath
    ? { path: currentTranscriptPath, ...(currentTranscriptRoot ? { writableTreeRoot: currentTranscriptRoot } : {}) }
    : null),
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

function writePiJsonl(records: object[], sessionUuid = SESSION_UUID): string {
  const dir = join(TEST_ROOT, 'sessions');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `2026-10-20T01-00-00-000Z_${sessionUuid}.jsonl`);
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
    currentTranscriptRoot = undefined;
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
    ds.turnNativeSessionIds = new Map([['om_turn_2', SESSION_UUID]]);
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

  it('keeps early-final model bound to the exact native turn across managed and adopt rotation', () => {
    const nativeA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const nativeB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const pathA = writePiJsonl([
      { type: 'session', version: 3, id: nativeA, cwd: '/tmp/pi-work' },
      { type: 'model_change', provider: 'probe', modelId: 'native-A-model' },
    ], nativeA);
    const pathB = writePiJsonl([
      { type: 'session', version: 3, id: nativeB, cwd: '/tmp/pi-work' },
      { type: 'model_change', provider: 'probe', modelId: 'native-B-model' },
    ], nativeB);
    currentTranscriptPath = pathA;

    // Managed pre-attach: neither the B anchor nor the B path exists yet.
    const managed = makePiSession({ activeModel: 'native-A-model' });
    managed.piTranscriptRuntime = { path: pathA, workerGeneration: 1 };
    expect(getDaemonReplyCardRenderSnapshot(managed, { turnId: 'managed-pre-attach', finalSend: true }, 'pi').usage.model)
      .toBeUndefined();
    managed.turnNativeSessionIds = new Map([['managed-pre-attach', nativeB]]);
    expect(getDaemonReplyCardRenderSnapshot(managed, { turnId: 'managed-pre-attach', finalSend: true }, 'pi').usage.model)
      .toBeUndefined();
    managed.piTranscriptRuntime = { path: pathB, workerGeneration: 1 };
    expect(getDaemonReplyCardRenderSnapshot(managed, { turnId: 'managed-pre-attach', finalSend: true }, 'pi').usage.model)
      .toBe('native-B-model');

    const ds = makePiSession({ activeModel: 'daemon-previous-model', statuslineActiveModelStale: true });
    ds.session.cliSessionId = nativeA;
    ds.session.adoptedFrom = { cliId: 'pi', sessionId: nativeA, cwd: '/tmp/pi-work' } as any;

    // With no per-turn anchor, an adopt may not borrow the current global A.
    ds.piTranscriptRuntime = { path: pathA, workerGeneration: 1 };
    expect(getDaemonReplyCardRenderSnapshot(ds, { turnId: 'early-no-anchor', finalSend: true }, 'pi').usage.model)
      .toBeUndefined();

    // The turn itself is known as B, but the worker's next rotation poll has
    // not advanced the daemon's cached A path yet. Never render A as B.
    ds.turnNativeSessionIds = new Map([
      ['early-poll-gap', nativeB], ['early-B', nativeB], ['early-retired-A', nativeA],
    ]);
    const pollGap = getDaemonReplyCardRenderSnapshot(ds, { turnId: 'early-poll-gap', finalSend: true }, 'pi');
    expect(pollGap.usage.model).toBeUndefined();
    expect(pollGap.usage.model).not.toBe('native-A-model');

    ds.piTranscriptRuntime = { path: pathB, workerGeneration: 1 };
    expect(getDaemonReplyCardRenderSnapshot(ds, { turnId: 'early-B', finalSend: true }, 'pi').usage.model)
      .toBe('native-B-model');

    // A delayed final from retired A must not inherit B either.
    const retiredTurn = getDaemonReplyCardRenderSnapshot(ds, { turnId: 'early-retired-A', finalSend: true }, 'pi');
    expect(retiredTurn.usage.model).toBeUndefined();

    ds.piTranscriptRuntime = { path: null, workerGeneration: 1 };
    const detached = getDaemonReplyCardRenderSnapshot(ds, { turnId: 'early-detached', finalSend: true }, 'pi');
    expect(detached.usage.model).toBeUndefined();
    expect(detached.usage.model).not.toBe('native-A-model');

    // An older worker has no current-path channel. The unchanged adopt id fails
    // closed; a durable id actually advanced to B is still valid evidence.
    ds.piTranscriptRuntime = undefined;
    currentTranscriptPath = pathA;
    const unproven = getDaemonReplyCardRenderSnapshot(ds, { turnId: 'old-unproven', finalSend: true }, 'pi');
    expect(unproven.usage.model).toBeUndefined();
    expect(unproven.usage.model).not.toBe('native-A-model');
    ds.session.cliSessionId = nativeB;
    ds.turnNativeSessionIds.set('old-durable-B', nativeB);
    currentTranscriptPath = pathB;
    expect(getDaemonReplyCardRenderSnapshot(ds, { turnId: 'old-durable-B', finalSend: true }, 'pi').usage.model)
      .toBe('native-B-model');
  });

  it('does not render a model from outside the current transcript trust root', () => {
    const nativeA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const trustRoot = join(TEST_ROOT, 'trust');
    const nativeDir = join(trustRoot, 'native');
    const outsideDir = join(TEST_ROOT, 'outside');
    const filename = `2027-01-01T00-00-00-000Z_${nativeA}.jsonl`;
    const writeModel = (dir: string, model: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, filename), JSON.stringify({ type: 'model_change', provider: 'probe', modelId: model }) + '\n');
    };
    writeModel(nativeDir, 'inside-model');
    writeModel(outsideDir, 'outside-model');
    const insidePath = join(nativeDir, filename);
    const ds = makePiSession({ activeModel: 'inside-model', statuslineActiveModelStale: true });
    ds.turnNativeSessionIds = new Map([['safe-before', nativeA], ['safe-after', nativeA]]);
    ds.piTranscriptRuntime = { path: insidePath, writableTreeRoot: trustRoot, workerGeneration: 1 };

    expect(getDaemonReplyCardRenderSnapshot(ds, { turnId: 'safe-before', finalSend: true }, 'pi').usage.model)
      .toBe('inside-model');
    renameSync(nativeDir, `${nativeDir}-held`);
    symlinkSync(outsideDir, nativeDir, 'dir');
    const escaped = getDaemonReplyCardRenderSnapshot(ds, { turnId: 'safe-after', finalSend: true }, 'pi');
    expect(escaped.usage.model).toBe('inside-model');
    expect(escaped.usage.model).not.toBe('outside-model');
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

  it('publishes turn_native_anchor for a @initial.prompt.md first turn so final=1 keeps the Pi model in the footer', () => {
    const promptBody = '<role context="team">Botmux</role>\n请直接回复 ok';
    const promptFile = '/home/tester/.botmux/data/pi-initial-prompts/sess-pi-legacy-1/initial.prompt.md';
    const transcriptPath = writePiJsonl([
      { type: 'session', version: 1, id: SESSION_UUID, timestamp: '2026-10-20T01:00:00.000Z', cwd: '/tmp/pi-work' },
      { type: 'model_change', timestamp: '2026-10-20T01:00:01.000Z', provider: 'airouterk2', modelId: 'airouterk2/deepseek-4.1-flash' },
      {
        type: 'message',
        id: 'dd84cdc8',
        timestamp: '2026-10-20T01:00:02.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: `<file name="${promptFile}">\n${promptBody}\n</file>\n` }],
        },
      },
      {
        type: 'message',
        id: 'a1',
        timestamp: '2026-10-20T01:00:05.000Z',
        message: {
          role: 'assistant',
          provider: 'airouterk2',
          model: 'airouterk2/deepseek-4.1-flash',
          content: [{ type: 'toolCall', name: 'bash', arguments: { command: 'botmux send --response-kind final ok' } }],
          stopReason: 'toolUse',
        },
      },
    ]);
    currentTranscriptPath = transcriptPath;

    const ds = makePiSession();
    ds.piTranscriptRuntime = { path: transcriptPath, workerGeneration: 1 };

    const queue = new CodexBridgeQueue();
    const publishedAnchors: Array<{ turnId: string; nativeTurnId: string; nativeSessionId?: string }> = [];
    queue.setTurnStartObserver((turn, evidence) => {
      if (evidence?.exactUserInputMatch !== true || !turn.nativeTurnId) return;
      publishObservedTurnNativeAnchor({
        turnId: turn.turnId,
        dispatchAttempt: turn.dispatchAttempt,
        nativeSessionId: turn.sourceSessionId,
        nativeTurnId: turn.nativeTurnId,
        updateAnchor: () => {},
        sendAnchor: frame => {
          publishedAnchors.push(frame);
          rememberTurnNativeTurnId(ds, frame.turnId, frame.dispatchAttempt, frame.nativeTurnId);
          if (frame.nativeSessionId) {
            rememberTurnNativeSessionId(ds, frame.turnId, frame.dispatchAttempt, frame.nativeSessionId);
          }
        },
      });
    });

    queue.mark('om_first_turn', promptBody, Date.parse('2026-10-20T01:00:01.500Z'), 1, undefined, undefined, false, `@${promptFile}`);
    queue.ingest(drainPiTranscript(transcriptPath, 0).events);

    expect(publishedAnchors).toEqual([
      expect.objectContaining({
        turnId: 'om_first_turn',
        dispatchAttempt: 1,
        nativeTurnId: 'dd84cdc8',
        nativeSessionId: SESSION_UUID,
      }),
    ]);

    const snapshot = getDaemonReplyCardRenderSnapshot(ds, { turnId: 'om_first_turn', dispatchAttempt: 1, finalSend: true }, 'pi');
    expect(snapshot.usage.model).toBe('airouterk2/deepseek-4.1-flash');

    const card = renderLegacyFinalCard(ds, { turnId: 'om_first_turn', dispatchAttempt: 1, finalSend: true }, 'ok');
    expect(card).toContain('**deepseek-4.1-flash**');
  });
});
