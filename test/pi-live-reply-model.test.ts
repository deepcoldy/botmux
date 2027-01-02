import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { config } from '../src/config.js';
import { PI_SESSION_STATE_FILE_ENV } from '../src/adapters/cli/pi-turn-boundary-extension.js';
import { readResolvedPiLiveReplyModel, readSendPiLiveReplyModel } from '../src/services/pi-live-reply-model.js';
import { projectLarkTurnInbound, recordSessionTurnInput, stageSessionTurnInbound, updateSessionTurnNativeAnchor } from '../src/services/session-turns.js';
import { resolveSessionTranscriptPath } from '../src/services/transcript-resolver.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { isAuthoritativeStructuredTranscriptTurn } from '../src/services/submit-confirmation.js';
import { publishObservedTurnNativeAnchor } from '../src/core/turn-native-anchor.js';

const BOTMUX_ID = '11111111-1111-4111-8111-111111111111';
const NATIVE_A = '22222222-2222-4222-8222-222222222222';
const NATIVE_B = '33333333-3333-4333-8333-333333333333';
const APP_ID = `cli_pi_live_reply_${process.pid}`;
const ROOT = join(tmpdir(), `pi-live-reply-${process.pid}`);
const CWD = join(ROOT, 'work');
const STATE_RECORD = join(config.session.dataDir, 'sessions', `${BOTMUX_ID}.pi-transcript-dir`);
let botsRoot: string;
let nativeDir: string;

function writeTranscript(dir: string, sessionId: string, model: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `2027-01-01T00-00-00-000Z_${sessionId}.jsonl`);
  writeFileSync(path, [
    { type: 'session', version: 3, id: sessionId, cwd: CWD },
    { type: 'model_change', provider: 'probe', modelId: model },
    { type: 'message', message: { role: 'assistant', provider: 'probe', model, content: [], stopReason: 'toolUse' } },
  ].map(JSON.stringify).join('\n') + '\n');
  return path;
}

beforeEach(() => {
  vi.stubEnv('SESSION_DATA_DIR', config.session.dataDir);
  botsRoot = join(dirname(config.session.dataDir), 'bots');
  nativeDir = join(botsRoot, APP_ID, 'pi-native');
  mkdirSync(CWD, { recursive: true });
  mkdirSync(dirname(STATE_RECORD), { recursive: true });
  writeFileSync(STATE_RECORD, JSON.stringify(nativeDir));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(ROOT, { recursive: true, force: true });
  rmSync(join(botsRoot, APP_ID), { recursive: true, force: true });
  rmSync(STATE_RECORD, { force: true });
});

describe('Pi live reply model resolution', () => {
  it('uses the current native session id instead of the original adopt identity', () => {
    const pathA = writeTranscript(nativeDir, NATIVE_A, 'native-A-model');
    const pathB = writeTranscript(nativeDir, NATIVE_B, 'native-B-model');
    const stateFile = join(ROOT, 'pi-active-session.json');
    writeFileSync(stateFile, JSON.stringify({
      sessionId: NATIVE_B, sessionFile: pathB, sessionFileOffset: 128,
      runtimeModel: 'native-B-model', reason: 'resume', updatedAtMs: Date.now(),
    }));
    vi.stubEnv(PI_SESSION_STATE_FILE_ENV, stateFile);

    const session = {
      sessionId: BOTMUX_ID,
      cliId: 'pi', cliSessionId: NATIVE_A,
      adoptedFrom: { cliId: 'pi', sessionId: NATIVE_A, cwd: CWD },
      workingDir: CWD, backendType: 'tmux' as const,
    };
    const model = readSendPiLiveReplyModel(session, APP_ID);
    expect(model).toBe('native-B-model');
    expect(model).not.toBe('native-A-model');
    expect(pathA).not.toBe(pathB);
  });

  it('uses the exact turn anchor instead of the current native state for offline retired turns', () => {
    writeTranscript(nativeDir, NATIVE_A, 'native-A-model');
    writeTranscript(nativeDir, NATIVE_B, 'native-B-model');
    const stateFile = join(ROOT, 'pi-active-session.json');
    writeFileSync(stateFile, JSON.stringify({ sessionId: NATIVE_B, reason: 'resume', updatedAtMs: Date.now() }));
    vi.stubEnv(PI_SESSION_STATE_FILE_ENV, stateFile);
    for (const [turnId, text] of [['retired-A', 'old prompt'], ['current-B', 'new prompt']] as const) {
      stageSessionTurnInbound(config.session.dataDir, BOTMUX_ID, turnId, projectLarkTurnInbound({
        messageId: turnId, rootId: turnId, parentId: 'fixture-parent', senderId: 'fixture-sender',
        senderType: 'user', createTime: '0', msgType: 'text', content: text, mentions: [],
      }, []));
      recordSessionTurnInput({ dataDir: config.session.dataDir, sessionId: BOTMUX_ID, turnId, input: text, cliId: 'pi' });
    }
    updateSessionTurnNativeAnchor(config.session.dataDir, BOTMUX_ID, 'retired-A', NATIVE_A, 'entry-A');
    updateSessionTurnNativeAnchor(config.session.dataDir, BOTMUX_ID, 'current-B', NATIVE_B, 'entry-B');
    const session = {
      sessionId: BOTMUX_ID, cliId: 'pi', cliSessionId: NATIVE_A,
      adoptedFrom: { cliId: 'pi', sessionId: NATIVE_A, cwd: CWD },
      workingDir: CWD, backendType: 'tmux' as const,
    };
    expect(readSendPiLiveReplyModel(session, APP_ID, 'retired-A', undefined, config.session.dataDir))
      .toBe('native-A-model');
    expect(readSendPiLiveReplyModel(session, APP_ID, 'current-B', undefined, config.session.dataDir))
      .toBe('native-B-model');
    expect(readSendPiLiveReplyModel(session, APP_ID, 'current-B', 2, config.session.dataDir))
      .toBeUndefined();
  });

  it('rejects an input-time cliSessionId without a native entry id as turn proof', () => {
    writeTranscript(nativeDir, NATIVE_A, 'native-A-model');
    writeTranscript(nativeDir, NATIVE_B, 'native-B-model');
    const stateFile = join(ROOT, 'pi-active-session.json');
    writeFileSync(stateFile, JSON.stringify({ sessionId: NATIVE_B, reason: 'resume', updatedAtMs: Date.now() }));
    vi.stubEnv(PI_SESSION_STATE_FILE_ENV, stateFile);
    stageSessionTurnInbound(config.session.dataDir, BOTMUX_ID, 'input-only-A', projectLarkTurnInbound({
      messageId: 'input-only-A', rootId: 'input-only-A', parentId: 'fixture-parent', senderId: 'fixture-sender',
      senderType: 'user', createTime: '0', msgType: 'text', content: 'old prompt', mentions: [],
    }, []));
    recordSessionTurnInput({
      dataDir: config.session.dataDir, sessionId: BOTMUX_ID, turnId: 'input-only-A',
      input: 'old prompt', cliId: 'pi', cliSessionId: NATIVE_A,
    });
    const session = {
      sessionId: BOTMUX_ID, cliId: 'pi', cliSessionId: NATIVE_B,
      workingDir: CWD, backendType: 'tmux' as const,
    };
    expect(readSendPiLiveReplyModel(session, APP_ID, 'input-only-A', undefined, config.session.dataDir))
      .toBeUndefined();
  });

  it('fails closed for an unproven adopt id but accepts a durable id updated to B', () => {
    writeTranscript(nativeDir, NATIVE_A, 'native-A-model');
    writeTranscript(nativeDir, NATIVE_B, 'native-B-model');
    vi.stubEnv(PI_SESSION_STATE_FILE_ENV, '');
    const session = {
      sessionId: BOTMUX_ID,
      cliId: 'pi', cliSessionId: NATIVE_A,
      adoptedFrom: { cliId: 'pi', sessionId: NATIVE_A, cwd: CWD },
      workingDir: CWD, backendType: 'tmux' as const,
    };
    expect(readSendPiLiveReplyModel(session, APP_ID)).toBeUndefined();
    expect(readSendPiLiveReplyModel({ ...session, cliSessionId: NATIVE_B }, APP_ID))
      .toBe('native-B-model');
  });

  it('refuses a resolver-approved path whose parent is replaced by an escaping symlink', () => {
    const path = writeTranscript(nativeDir, NATIVE_A, 'inside-model');
    const outsideDir = join(ROOT, 'outside');
    writeTranscript(outsideDir, NATIVE_A, 'outside-model');
    const resolved = resolveSessionTranscriptPath({
      cliId: 'pi', sessionId: BOTMUX_ID, cliSessionId: NATIVE_A,
      cwd: CWD, larkAppId: APP_ID, fresh: true,
    });
    expect(resolved).toMatchObject({ path, writableTreeRoot: botsRoot });
    expect(readResolvedPiLiveReplyModel(resolved)).toBe('inside-model');

    renameSync(nativeDir, `${nativeDir}-held`);
    symlinkSync(outsideDir, nativeDir, 'dir');
    expect(readResolvedPiLiveReplyModel(resolved)).toBeUndefined();
  });

  it('records native session identity independently for each exact turn and attempt', () => {
    const worker = {} as any;
    const ds: any = {
      worker, workerGeneration: 2,
      session: { sessionId: BOTMUX_ID, cliId: 'pi', workerGeneration: 2 },
    };
    const frames: any[] = [];
    const workerScope: Record<string, any> = {
      startupNativeInputSeen: false,
      sessionId: BOTMUX_ID,
      cliSpawnGeneration: 1,
      lastInitConfig: { cliId: 'pi', adoptMode: false },
      codexRpcEngine: undefined,
      codexBridgeRolloutPath: '/tmp/current.jsonl',
      nativeSessionForkPending: () => false,
      turnTerminalEmitted: () => false,
      inflightInputs: { onTurnStarted() {} },
      queuedActivationReceipts: {},
      isAuthoritativeStructuredTranscriptTurn,
      inputDeliveryEvidence: { observeAuthoritativeReceipt() {} },
      acknowledgeNativeInputConsumed: () => { throw new Error('Pi must not use native_input_consumed'); },
      publishObservedTurnNativeAnchor,
      updateSessionTurnNativeAnchor,
      send: (frame: any) => frames.push(frame),
      log: () => {},
    };
    const observe = loadWorkerFunction('observeAuthoritativeStructuredTurnStart', workerScope);
    for (const [turnId, dispatchAttempt, nativeSessionId, nativeTurnId] of [
      ['turn-B', 1, NATIVE_B, 'entry-B'],
      ['retired-A', undefined, NATIVE_A, 'entry-A'],
    ] as const) {
      workerScope.currentBotmuxTurnId = turnId;
      workerScope.currentBotmuxDispatchAttempt = dispatchAttempt;
      workerScope.inputDeliveryObservedCliSessionId = nativeSessionId;
      observe({ turnId, dispatchAttempt, started: true, sourceSessionId: nativeSessionId,
        nativeTurnId, userUuid: nativeTurnId, isLocal: false }, { exactUserInputMatch: true });
    }
    expect(frames.some(frame => frame.type === 'native_input_consumed')).toBe(false);
    expect(frames.map(frame => frame.type)).toEqual(['turn_native_anchor', 'turn_native_anchor']);
    expect(frames.map(frame => frame.nativeSessionId)).toEqual([NATIVE_B, NATIVE_A]);

    const handle = loadWorkerPoolMessageHandlers(['turn_native_anchor'], {
      ds, worker, workerGeneration: 2, effectiveCliId: 'pi',
    });
    for (const frame of frames) handle(frame);
    expect(ds.turnNativeSessionIds.get('turn-B\0' + '1')).toBe(NATIVE_B);
    expect(ds.turnNativeSessionIds.get('retired-A')).toBe(NATIVE_A);
  });

  it('binds current transcript IPC to the live worker generation and preserves an explicit null gap', () => {
    const worker = {} as any;
    const ds: any = {
      worker, workerGeneration: 2,
      session: { sessionId: BOTMUX_ID, cliId: 'pi', workerGeneration: 2 },
    };
    const handle = loadWorkerPoolMessageHandlers(['pi_transcript_runtime'], {
      ds, worker, workerGeneration: 2, effectiveCliId: 'pi',
    });
    handle({ type: 'pi_transcript_runtime', path: '/tmp/current-B.jsonl', writableTreeRoot: '/tmp/root' });
    expect(ds.piTranscriptRuntime).toEqual({ path: '/tmp/current-B.jsonl', writableTreeRoot: '/tmp/root', workerGeneration: 2 });

    const stale = loadWorkerPoolMessageHandlers(['pi_transcript_runtime'], {
      ds, worker, workerGeneration: 1, effectiveCliId: 'pi',
    });
    stale({ type: 'pi_transcript_runtime', path: '/tmp/stale-A.jsonl' });
    expect(ds.piTranscriptRuntime.path).toBe('/tmp/current-B.jsonl');

    handle({ type: 'pi_transcript_runtime', path: null });
    expect(ds.piTranscriptRuntime).toEqual({ path: null, workerGeneration: 2 });
  });
});
