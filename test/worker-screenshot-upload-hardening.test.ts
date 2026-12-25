import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isCodexAppCliId } from '../src/adapters/cli/types.js';
import { screenshotUsageLimitDedupSuffix } from '../src/utils/cli-usage-limit.js';

const source = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');

function functionSlice(name: string, nextName: string): string {
  const asyncStart = source.indexOf(`async function ${name}`);
  const start = asyncStart >= 0 ? asyncStart : source.indexOf(`function ${name}`);
  const end = source.indexOf(`function ${nextName}`, start + 1);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

type CaptureHarness = {
  captureAndUpload(): Promise<void>;
  inFlight(): boolean;
  lastHash(): string;
  setLastHash(hash: string): void;
  /** Simulate setCaptureIdentity(): tuple change bumps the capture revision. */
  setTurn(turnId: string | undefined, attempt: number | undefined): void;
  revision(): number;
  /** Simulate applyDisplayMode(): mode change + generation bump + hash reset. */
  applyDisplayMode(mode: 'hidden' | 'screenshot'): void;
  /** Simulate direct Web Terminal input submission. */
  bumpInputGeneration(): number;
};

function executeProductionCapture(deps: Record<string, unknown>): CaptureHarness {
  // worker.ts is an executable process entrypoint and cannot be imported into a
  // unit test safely. Compile its exact production function body instead, then
  // inject only the globals used by the screenshot path under test.
  const captureJs = ts.transpileModule(
    functionSlice('captureAndUpload', 'applyDisplayMode'),
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const factory = new Function('deps', 'screenshotUsageLimitDedupSuffix', `
    const {
      logScreenshotSkip, backend, renderCols, renderRows,
      renderer, createHash, clamp, captureToPng, uploadImageBuffer, logError,
      projectedRuntimeScreenStatus, send, classifyScreenUsageLimit, log, cliAdapter,
    } = deps;
    // Production snapshotToPng reports the canvas grid it rendered; mocks that
    // omit it default to the render grid.
    const snapshotToPng = async (...args) => {
      const result = await deps.snapshotToPng(...args);
      return result ? { cols: renderCols, rows: renderRows, ...result } : result;
    };
    const {
      MIN_RENDER_COLS = 1, MAX_RENDER_COLS = 1000, MIN_RENDER_ROWS = 1, MAX_RENDER_ROWS = 1000,
    } = deps;
    let currentBotmuxTurnId = deps.currentBotmuxTurnId;
    let currentBotmuxDispatchAttempt = deps.currentBotmuxDispatchAttempt;
    let screenshotDisplayGeneration = 0;
    let captureRevision = 0;
    let webTerminalInputGeneration = typeof deps.webTerminalInputGeneration === 'number' ? deps.webTerminalInputGeneration : 0;
    let displayMode = 'screenshot';
    let awaitingFirstPrompt = false;
    let apiOnlyForUpload = false;
    let larkAppIdForUpload = 'app';
    let larkAppSecretForUpload = deps.larkAppSecretForUpload ?? 'secret';
    let larkHostedForUpload = deps.larkHostedForUpload === true;
    let larkBrandForUpload = 'feishu';
    // 与 src/worker.ts 的模块级上传身份变量保持一致：captureAndUpload 的上传
    // 调用会把它作为第 6 参传给 uploadImageBuffer；源码切片求值时该自由变量
    // 必须在 harness 作用域内声明（测试默认 undefined，等价于未配置自定义基址）。
    // 注意：这里是 new Function 的原始 JS 函数字符串，不能写 TS 类型标注。
    let larkOpenApiBaseUrlForUpload;
    let screenshotCaptureInFlight = false;
    let lastShotHash = '';
    let lastUploadLogAtMs = 0;
    ${captureJs}
    return {
      captureAndUpload,
      inFlight: () => screenshotCaptureInFlight,
      lastHash: () => lastShotHash,
      setLastHash: (hash) => { lastShotHash = hash; },
      setTurn: (turnId, attempt) => {
        // Mirrors production setCaptureIdentity's state effects.
        if (turnId !== currentBotmuxTurnId || attempt !== currentBotmuxDispatchAttempt) captureRevision += 1;
        currentBotmuxTurnId = turnId;
        currentBotmuxDispatchAttempt = attempt;
      },
      revision: () => captureRevision,
      applyDisplayMode: (mode) => {
        // Mirrors production applyDisplayMode's state effects (loop control is
        // outside the capture function under test).
        displayMode = mode;
        screenshotDisplayGeneration += 1;
        lastShotHash = '';
      },
      bumpInputGeneration: () => {
        webTerminalInputGeneration += 1;
        return webTerminalInputGeneration;
      },
    };
  `);
  return factory(deps, screenshotUsageLimitDedupSuffix) as CaptureHarness;
}

afterEach(() => vi.useRealTimers());

describe('worker screenshot upload hardening', () => {
  it('uses host upload with an empty hosted app secret instead of skipping the frame', async () => {
    const uploadImageBuffer = vi.fn(async () => 'img_hosted');
    const send = vi.fn();
    const harness = executeProductionCapture({
      logScreenshotSkip: vi.fn(),
      snapshotToPng: vi.fn(async () => ({ ansi: 'hosted-frame', png: Buffer.from('png'), content: 'hosted-frame' })),
      backend: {}, renderCols: 80, renderRows: 24, renderer: null,
      createHash: vi.fn(), clamp: vi.fn(), captureToPng: vi.fn(), uploadImageBuffer,
      logError: vi.fn(), log: vi.fn(), projectedRuntimeScreenStatus: () => 'working', send,
      classifyScreenUsageLimit: () => ({ status: 'working' }),
      larkHostedForUpload: true, larkAppSecretForUpload: '',
    });
    await harness.captureAndUpload();
    expect(uploadImageBuffer).toHaveBeenCalledOnce();
    expect(uploadImageBuffer.mock.calls[0]?.[1]).toBe('');
    expect(uploadImageBuffer.mock.calls[0]?.[5]).toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'screenshot_uploaded', imageKey: 'img_hosted' }));
  });

  it('delivers an unchanged-pixel recovery edge once without continuously reuploading it', async () => {
    let usageLimitRecovery: 'antigravity-ready-composer' | undefined;
    const send = vi.fn();
    const uploadImageBuffer = vi.fn(async () => `img_${uploadImageBuffer.mock.calls.length}`);
    const harness = executeProductionCapture({
      logScreenshotSkip: vi.fn(),
      snapshotToPng: vi.fn(async () => ({ ansi: 'same-frame', png: Buffer.from('png'), content: 'same-frame' })),
      backend: {}, renderCols: 80, renderRows: 24, renderer: null,
      createHash: vi.fn(), clamp: vi.fn(), captureToPng: vi.fn(), uploadImageBuffer,
      logError: vi.fn(), log: vi.fn(), projectedRuntimeScreenStatus: () => 'idle', send,
      classifyScreenUsageLimit: () => ({ status: 'idle', ...(usageLimitRecovery ? { usageLimitRecovery } : {}) }),
      currentBotmuxTurnId: 'turn_1', currentBotmuxDispatchAttempt: 1,
      cliAdapter: { id: 'antigravity' },
    });

    await harness.captureAndUpload();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0].usageLimitRecovery).toBeUndefined();

    usageLimitRecovery = 'antigravity-ready-composer';
    await harness.captureAndUpload();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      type: 'screenshot_uploaded', status: 'idle', usageLimitRecovery: 'antigravity-ready-composer',
    });
    expect(uploadImageBuffer).toHaveBeenCalledTimes(2);

    await harness.captureAndUpload();
    expect(send).toHaveBeenCalledTimes(2);
    expect(uploadImageBuffer).toHaveBeenCalledTimes(2);
  });

  it('keeps other CLIs on the original unchanged-pixel fast path without reclassifying', async () => {
    const classifyScreenUsageLimit = vi.fn(() => ({ status: 'idle' }));
    const harness = executeProductionCapture({
      logScreenshotSkip: vi.fn(),
      snapshotToPng: vi.fn(async () => ({ ansi: 'same-frame', png: Buffer.from('png'), content: 'same-frame' })),
      backend: {}, renderCols: 80, renderRows: 24, renderer: null,
      createHash: vi.fn(), clamp: vi.fn(), captureToPng: vi.fn(),
      uploadImageBuffer: vi.fn(async () => 'img'), logError: vi.fn(), log: vi.fn(),
      projectedRuntimeScreenStatus: () => 'idle', send: vi.fn(), classifyScreenUsageLimit,
      currentBotmuxTurnId: 'turn_1', currentBotmuxDispatchAttempt: 1,
      cliAdapter: { id: 'codex' },
    });

    await harness.captureAndUpload();
    const initialClassifications = classifyScreenUsageLimit.mock.calls.length;
    await harness.captureAndUpload();
    expect(classifyScreenUsageLimit).toHaveBeenCalledTimes(initialClassifications);
  });

  it('single-flights a hanging upload, stays responsive, then retries the failed unchanged frame', async () => {
    vi.useFakeTimers();

    let frame = 'same-frame';
    let concurrentUploads = 0;
    let maxConcurrentUploads = 0;
    let uploadCalls = 0;
    let rejectFirstUpload!: (error: Error) => void;
    const snapshotToPng = vi.fn(async () => ({
      ansi: frame,
      png: Buffer.from('png'),
      content: frame,
    }));
    const uploadImageBuffer = vi.fn(async () => {
      uploadCalls += 1;
      concurrentUploads += 1;
      maxConcurrentUploads = Math.max(maxConcurrentUploads, concurrentUploads);
      if (uploadCalls === 1) {
        return await new Promise<string>((_resolve, reject) => {
          rejectFirstUpload = (error) => {
            concurrentUploads -= 1;
            reject(error);
          };
        });
      }
      concurrentUploads -= 1;
      return `img_${uploadCalls}`;
    });
    const send = vi.fn();
    const messageCallback = vi.fn();
    const harness = executeProductionCapture({
      logScreenshotSkip: vi.fn(),
      snapshotToPng,
      backend: {},
      renderCols: 80,
      renderRows: 24,
      renderer: null,
      createHash: vi.fn(),
      clamp: vi.fn(),
      captureToPng: vi.fn(),
      uploadImageBuffer,
      logError: vi.fn(),
      log: vi.fn(),
      projectedRuntimeScreenStatus: () => 'working',
      send,
      classifyScreenUsageLimit: () => ({ status: 'working' }),
      currentBotmuxTurnId: 'turn_1',
      currentBotmuxDispatchAttempt: 1,
    });

    const firstCapture = harness.captureAndUpload();
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.inFlight()).toBe(true);
    expect(uploadCalls).toBe(1);

    const ticker = setInterval(() => { void harness.captureAndUpload(); }, 10_000);
    setTimeout(messageCallback, 5_000);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(messageCallback).toHaveBeenCalledOnce();
    expect(snapshotToPng).toHaveBeenCalledOnce();
    expect(uploadCalls).toBe(1);
    expect(maxConcurrentUploads).toBe(1);
    expect(send).not.toHaveBeenCalled();

    rejectFirstUpload(new Error('token request timed out'));
    await firstCapture;
    expect(harness.inFlight()).toBe(false);
    expect(harness.lastHash()).toBe('');

    await harness.captureAndUpload();
    expect(uploadCalls).toBe(2);
    expect(snapshotToPng).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
    // Dedup key = captureRevision:displayGeneration:<cols>x<rows>:pixelHash.
    expect(harness.lastHash()).toBe('0:0:80x24:same-frame');
    expect(harness.inFlight()).toBe(false);

    frame = 'next-frame';
    await harness.captureAndUpload();
    expect(uploadCalls).toBe(3);
    expect(send).toHaveBeenCalledTimes(2);
    expect(harness.inFlight()).toBe(false);
    clearInterval(ticker);
  });

  it('does not let a failed upload roll back a newer display-mode hash reset', async () => {
    let rejectUpload!: (error: Error) => void;
    const harness = executeProductionCapture({
      logScreenshotSkip: vi.fn(),
      snapshotToPng: vi.fn(async () => ({
        ansi: 'attempted-frame',
        png: Buffer.from('png'),
        content: 'attempted-frame',
      })),
      backend: {},
      renderCols: 80,
      renderRows: 24,
      renderer: null,
      createHash: vi.fn(),
      clamp: vi.fn(),
      captureToPng: vi.fn(),
      uploadImageBuffer: vi.fn(() => new Promise<string>((_resolve, reject) => {
        rejectUpload = reject;
      })),
      logError: vi.fn(),
      log: vi.fn(),
      projectedRuntimeScreenStatus: () => 'working',
      send: vi.fn(),
      classifyScreenUsageLimit: () => ({ status: 'working' }),
      currentBotmuxTurnId: 'turn_1',
      currentBotmuxDispatchAttempt: 1,
    });

    harness.setLastHash('previous-frame');
    const capture = harness.captureAndUpload();
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.lastHash()).toBe('0:0:80x24:attempted-frame');

    // applyDisplayMode() resets lastShotHash while an old upload may still be
    // pending. The old failure must not resurrect the pre-reset hash.
    harness.setLastHash('');
    rejectUpload(new Error('token request timed out'));
    await capture;

    expect(harness.lastHash()).toBe('');
    expect(harness.inFlight()).toBe(false);
  });

  function deferredUploadHarness(frameRef: { frame: string }) {
    const uploads: Array<{ resolve: (key: string) => void; reject: (err: Error) => void }> = [];
    const send = vi.fn();
    const logScreenshotSkip = vi.fn();
    const uploadImageBuffer = vi.fn(() => new Promise<string>((resolve, reject) => {
      uploads.push({ resolve, reject });
    }));
    const harness = executeProductionCapture({
      logScreenshotSkip,
      snapshotToPng: vi.fn(async () => ({
        ansi: frameRef.frame,
        png: Buffer.from('png'),
        content: frameRef.frame,
      })),
      backend: {},
      renderCols: 80,
      renderRows: 24,
      renderer: null,
      createHash: vi.fn(),
      clamp: vi.fn(),
      captureToPng: vi.fn(),
      uploadImageBuffer,
      logError: vi.fn(),
      log: vi.fn(),
      projectedRuntimeScreenStatus: () => 'working',
      send,
      classifyScreenUsageLimit: () => ({ status: 'working' }),
      currentBotmuxTurnId: 'turn_old',
      currentBotmuxDispatchAttempt: 1,
    });
    return { harness, uploads, send, uploadImageBuffer, logScreenshotSkip };
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  }

  it('drops an old-turn frame whose upload finishes after the successor turn started, then recaptures under the new turn', async () => {
    const frameRef = { frame: 'old-turn-frame' };
    const { harness, uploads, send, uploadImageBuffer } = deferredUploadHarness(frameRef);

    const capture = harness.captureAndUpload();
    await Promise.resolve();
    await Promise.resolve();
    expect(uploads).toHaveLength(1);
    expect(harness.lastHash()).toBe('0:0:80x24:old-turn-frame');

    // Successor turn begins (its card POST completes daemon-side) while the
    // old image is still uploading.
    harness.setTurn('turn_new', 1);
    uploads[0].resolve('img_old_turn');
    await capture;

    // Never relabelled as the new turn, never sent at all.
    expect(send).not.toHaveBeenCalled();
    // Guarded rollback: the stale frame does not poison dedup.
    expect(harness.lastHash()).toBe('');

    // The skipped immediate capture is retried under the current identity.
    await settle();
    expect(uploadImageBuffer).toHaveBeenCalledTimes(2);
    uploads[1].resolve('img_new_turn');
    await settle();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toMatchObject({
      type: 'screenshot_uploaded',
      imageKey: 'img_new_turn',
      turnId: 'turn_new',
      dispatchAttempt: 1,
    });
  });

  it('labels a frame with the turn/attempt captured before the first await', async () => {
    const frameRef = { frame: 'frame-a' };
    const { harness, uploads, send } = deferredUploadHarness(frameRef);
    const capture = harness.captureAndUpload();
    await Promise.resolve();
    await Promise.resolve();
    uploads[0].resolve('img_a');
    await capture;
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toMatchObject({ imageKey: 'img_a', turnId: 'turn_old', dispatchAttempt: 1 });
  });

  it('drops a frame from a superseded dispatch attempt of the same turn', async () => {
    const frameRef = { frame: 'attempt-1-frame' };
    const { harness, uploads, send } = deferredUploadHarness(frameRef);
    const capture = harness.captureAndUpload();
    await Promise.resolve();
    await Promise.resolve();
    harness.setTurn('turn_old', 2);
    uploads[0].resolve('img_attempt_1');
    await capture;
    expect(send).not.toHaveBeenCalled();
  });

  it('show → hide → show during an upload does not let the old frame cross the display generation', async () => {
    const frameRef = { frame: 'pre-toggle-frame' };
    const { harness, uploads, send } = deferredUploadHarness(frameRef);
    const capture = harness.captureAndUpload();
    await Promise.resolve();
    await Promise.resolve();
    harness.applyDisplayMode('hidden');
    harness.applyDisplayMode('screenshot');
    uploads[0].resolve('img_pre_toggle');
    await capture;
    expect(send).not.toHaveBeenCalled();
    // The newer display reset already cleared the hash; the stale frame must
    // not restore anything over it.
    expect(harness.lastHash()).toBe('');
    // Fresh capture after the toggle is delivered.
    frameRef.frame = 'post-toggle-frame';
    await settle();
    expect(uploads).toHaveLength(2);
    uploads[1].resolve('img_post_toggle');
    await settle();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toMatchObject({ imageKey: 'img_post_toggle' });
  });

  it('drops a frame when output was hidden during the upload and does not recapture', async () => {
    const frameRef = { frame: 'hidden-frame' };
    const { harness, uploads, send, uploadImageBuffer } = deferredUploadHarness(frameRef);
    const capture = harness.captureAndUpload();
    await Promise.resolve();
    await Promise.resolve();
    harness.applyDisplayMode('hidden');
    uploads[0].resolve('img_hidden');
    await capture;
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(uploadImageBuffer).toHaveBeenCalledOnce();
  });
});

// ─── Ported from Alex's independent acceptance review (round 1) ───────────
describe('independent acceptance capture await boundaries', () => {
  it('independent acceptance: a reset during snapshot must not restore an old dedup hash and strand the new card', async () => {
    // Ported from Alex R1; upload-count requirement relaxed per Alex's R2
    // correction: a frame already known stale is cancelled, not uploaded.
    let resolveSnapshot!: (value: any) => void;
    let snapshots = 0;
    const send = vi.fn();
    const snapshotToPng = vi.fn(() => {
      snapshots++;
      if (snapshots === 1) return new Promise(resolve => { resolveSnapshot = resolve; });
      return Promise.resolve({ ansi: 'prior-frame', png: Buffer.from('new'), content: 'prior-frame' });
    });
    const uploadImageBuffer = vi.fn(async (_a: string, _b: string, png: Buffer) => `img_${png.toString()}`);
    const harness = executeProductionCapture({ logScreenshotSkip: vi.fn(), snapshotToPng, backend: {}, renderCols: 80, renderRows: 24, renderer: null, createHash: vi.fn(), clamp: vi.fn(), captureToPng: vi.fn(), uploadImageBuffer, logError: vi.fn(), log: vi.fn(), projectedRuntimeScreenStatus: () => 'working', send, classifyScreenUsageLimit: () => ({ status: 'working' }), currentBotmuxTurnId: 'old_turn', currentBotmuxDispatchAttempt: 1 });
    harness.setLastHash('0:0:prior-frame');
    const pending = harness.captureAndUpload();
    harness.setTurn('new_turn', 1);
    harness.applyDisplayMode('hidden'); harness.applyDisplayMode('screenshot');
    resolveSnapshot({ ansi: 'intermediate-old-frame', png: Buffer.from('old'), content: 'intermediate-old-frame' });
    await pending;
    await new Promise(resolve => setTimeout(resolve, 20));
    // Old identity never uploads or sends; new identity sends even though its
    // pixels equal the pre-reset frame.
    expect(uploadImageBuffer.mock.calls.map(c => (c[2] as Buffer).toString())).not.toContain('old');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ imageKey: 'img_new', turnId: 'new_turn', dispatchAttempt: 1, captureRevision: 1 });
  });
});

// ─── V3 capture identity: worker side ─────────────────────────────────────

type IdentityHarness = {
  setCaptureIdentity(turnId: string | undefined, attempt: number | undefined): void;
  state(): { turnId?: string; attempt?: number; revision: number };
};

function executeProductionSetCaptureIdentity(send: (msg: unknown) => void): IdentityHarness {
  const start = source.indexOf('function setCaptureIdentity(');
  const end = source.indexOf('\n}\n', start) + 3;
  expect(start).toBeGreaterThanOrEqual(0);
  const js = ts.transpileModule(
    source.slice(start, end),
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const factory = new Function('send', `
    const workerSessionEventScope = undefined;
    const lastInitConfig = undefined;
    let cliAdapter;
    // The extracted setCaptureIdentity gates runner-final reset through this
    // predicate (PR #5578). These identity/revision tests never run a framed
    // runner, so the inert gate keeps the reset branch out of scope.
    const hasMinimaxFinalControl = () => false;
    let currentBotmuxTurnId;
    let currentBotmuxDispatchAttempt;
    let captureRevision = 0;
    let captureIdentityAnnounced = false;
    ${js}
    return {
      setCaptureIdentity,
      state: () => ({ turnId: currentBotmuxTurnId, attempt: currentBotmuxDispatchAttempt, revision: captureRevision }),
    };
  `);
  return factory(send) as IdentityHarness;
}

describe('V3 setCaptureIdentity (single identity writer)', () => {
  it('announces the initial (undefined, undefined) snapshot once, then bumps only on real tuple changes', () => {
    const send = vi.fn();
    const id = executeProductionSetCaptureIdentity(send);
    id.setCaptureIdentity(undefined, undefined);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toEqual({ type: 'capture_identity', revision: 0 });
    id.setCaptureIdentity(undefined, undefined); // unchanged → no event
    expect(send).toHaveBeenCalledTimes(1);
    id.setCaptureIdentity('om_a', undefined);
    id.setCaptureIdentity('om_a', undefined); // same write point twice → idempotent
    id.setCaptureIdentity('om_a', 2); // attempt change is a new identity
    id.setCaptureIdentity(undefined, undefined); // CLI exit/clear
    expect(send.mock.calls.map(c => c[0])).toEqual([
      { type: 'capture_identity', revision: 0 },
      { type: 'capture_identity', revision: 1, turnId: 'om_a' },
      { type: 'capture_identity', revision: 2, turnId: 'om_a', dispatchAttempt: 2 },
      { type: 'capture_identity', revision: 3 },
    ]);
    // A CLI restart re-enters through the same writer; revision never resets.
    id.setCaptureIdentity('om_a', 2);
    expect(id.state().revision).toBe(4);
  });

  // 源码结构护栏(K1)：「capture identity 只有 setCaptureIdentity 一个写入点」是代码结构本身的约束，
  // worker.ts 是进程入口无法 import，只能数源码里的赋值点。绕过它直接赋值会跳过 captureRevision 递增与
  // capture_identity 广播，daemon 就会把旧帧配给新卡片或让新卡片不刷新（#1800）。
  it('mutates the capture identity only inside setCaptureIdentity', () => {
    const assignments = source.match(/\bcurrentBotmux(TurnId|DispatchAttempt)\s*=(?!=)/g) ?? [];
    const start = source.indexOf('function setCaptureIdentity(');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = source.slice(start, source.indexOf('\n}\n', start));
    const insideWriter = body.match(/\bcurrentBotmux(TurnId|DispatchAttempt)\s*=(?!=)/g) ?? [];
    expect(insideWriter.length).toBeGreaterThan(0);
    expect(assignments).toHaveLength(insideWriter.length);
  });

  it('keeps capture identity on the running turn while type-ahead is queued, then advances it with the actual queued promotion', () => {
    const tree = ts.createSourceFile('worker.ts', source, ts.ScriptTarget.Latest, true);
    const findNode = (predicate: (node: ts.Node) => boolean): ts.Node => {
      let found: ts.Node | undefined;
      const visit = (node: ts.Node): void => {
        if (found) return;
        if (predicate(node)) { found = node; return; }
        ts.forEachChild(node, visit);
      };
      visit(tree);
      expect(found).toBeDefined();
      return found!;
    };
    const functions = [
      'setCaptureIdentity',
      'markTurnRetired',
      'rememberQueuedTurnAdvanceForPendingReady',
      'advanceQueuedTypeAheadTurn',
      'acknowledgeTurnInputCommitted',
    ]
      .map(name => findNode(node => ts.isFunctionDeclaration(node) && node.name?.text === name).getText(tree));
    const preparation = findNode(node => ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name) && node.name.text === 'prepareNormalWrite') as ts.VariableDeclaration;
    // Execute the full production preparation callback and queue promotion,
    // preserving the upstream distinction between type-ahead submission and
    // actual turn activation. Only unrelated write/marker IO is stubbed.
    const js = ts.transpileModule(
      [...functions, `const prepareNormalWrite = ${preparation.initializer!.getText(tree)};`].join('\n'),
      { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
    ).outputText;
    const send = vi.fn();
    const harness = new Function('send', 'isCodexAppCliId', 'randomBytes', `
      const workerSessionEventScope = undefined;
      let currentBotmuxTurnId, currentBotmuxDispatchAttempt, currentVcMeetingImTurnOrigin;
      let captureRevision = 0, captureIdentityAnnounced = false, currentTurnSteerPromoted = false;
      let queuedTypeAheadTurns = [], queuedTurnAdvanceConsumedForPrompt, cliSubmissionInFlight = null;
      const ptyOutputGeneration = { snapshot: () => 7 };
      // The flush write-edge preferred-model hold references these traex
      // symbols; this scenario is traex-agnostic, so stub them to make the
      // hold a no-op (undefined controller short-circuits the optional chain).
      const traexAutoModelController = undefined;
      const traexAutoModelRuntimeEligible = () => false;
      // This scenario has no writable Web terminal: the dirty-wire write gate
      // must stay open for the queue-only capture identity harness.
      const webTerminalInputWireDirty = () => false;
      // This dsh-tui scenario has no persistent TraeX steering lease. The
      // extracted callback still reads its enclosing flush-local binding.
      const reattachSteerFence = undefined;
      const retiredTurnIds = new Set();
      const started = [];
      const syncQueuedTurnsFromMarkerDisk = () => false;
      // No terminal has gone out for any queued record in this scenario.
      const turnTerminalEmitted = () => false, dropQueuedTurnRecord = () => false;
      // This capture-only scenario has no final delivery evidence; the shared
      // queue/preparation callbacks must retain their original promotion path.
      const currentTurnHasFinalEvidence = () => false;
      const resetFinalTransitionRetryBackoff = () => {};
      const markActiveTurnStarted = record => started.push(record);
      const writeCliPidMarker = () => {}, publishSandboxRelayCapability = () => {}, cancelAntigravityFoldedReconcilePending = () => {}, log = () => {};
      // Restart bookkeeping (restored-input settle) is short-circuited here; it is
      // covered by unsent-input-journal.test.ts and the restart integration tests.
      // No adapter rewrites the typed text here (flush-local in production).
      const preparedText = undefined;
      const noteCliInputWritten = () => {};
      const ordinaryImTurnDedupe = { commit: () => {} };
      let normalWritePrepared = false, item, durableWrite = false, durableTurnInFlight = false;
      let typeAheadWriteId;
      let promptReadyAtFlushStart = false, itemsWrittenInThisFlush = 0, turnSeq = 0, bridgeTurnId;
      let cliGenerationTurnWrites = 0;
      let webTerminalInputGeneration = 0, cliInterruptGeneration = 0;
      const cliSpawnGeneration = 1;
      const inputDeliveryEvidence = { start: () => {} };
      const renderer = { markNewTurn: () => {} }, writeRpcEngine = undefined;
      const inflightInputs = { onWrite: () => {} }, stuckDetector = undefined;
      const usageLimitTracker = { beginTurn: () => 1 }, currentUsageLimitSnapshot = () => undefined;
      const claudeBridgeActive = false, codexBridgeActive = false;
      // This capture/promotion harness only drives om_ turns, never a scheduled
      // run; prepareNormalWrite's post-drain boundary re-check is therefore inert.
      const isScheduledWrite = false;
      const lastInitConfig = { cliId: 'dsh-tui' }, cliAdapter = { reliableTurnTerminal: false };
      // setCaptureIdentity gates runner-final reset via this predicate (PR #5578);
      // this queue/promotion harness uses dsh-tui and never resets a final receiver.
      const hasMinimaxFinalControl = () => false;
      // Durable output handoff is negotiated per worker init; this queue-only
      // harness runs without one, so the fence write stays inert (the guard
      // short-circuits before TurnSendLedger is touched).
      const universalOutputHandoff = undefined;
      const stampMojoTurnMark = () => {}, markTurnExecutionStart = () => {};
      const logicalMsg = 'queued input', msg = logicalMsg;
      let submissionPreparationFailed = false;
      ${js}
      setCaptureIdentity('om_running', 1);
      return {
        enqueue: record => { item = record; durableWrite = record.dispatchAttempt !== undefined; normalWritePrepared = false; prepareNormalWrite(); },
        acknowledge: acknowledgeTurnInputCommitted,
        advance: () => advanceQueuedTypeAheadTurn('prompt_ready'),
        state: () => ({ turnId: currentBotmuxTurnId, attempt: currentBotmuxDispatchAttempt,
          revision: captureRevision, queued: queuedTypeAheadTurns, retired: [...retiredTurnIds], started }),
      };
    `)(send, isCodexAppCliId, randomBytes) as {
      enqueue(record: { turnId: string; dispatchAttempt: number }): void;
      acknowledge(turnId: string): void;
      advance(): boolean;
      state(): { turnId: string; attempt: number; revision: number; queued: unknown[]; retired: string[]; started: unknown[] };
    };
    send.mockClear();
    harness.enqueue({ turnId: 'om_queued', dispatchAttempt: 7 });
    harness.acknowledge('om_queued');
    expect(harness.state()).toEqual({
      turnId: 'om_running', attempt: 1, revision: 0,
      queued: [expect.objectContaining({ turnId: 'om_queued', dispatchAttempt: 7 })],
      retired: [], started: [],
    });
    expect(send.mock.calls.map(call => call[0])).toEqual([
      { type: 'type_ahead_queued', turnId: 'om_queued', writeId: expect.any(String), dispatchAttempt: 7 },
      { type: 'turn_input_committed', turnId: 'om_queued' },
    ]);

    expect(harness.advance()).toBe(true);
    expect(harness.state()).toEqual({
      turnId: 'om_queued', attempt: 7, revision: 1, queued: [], retired: ['om_running'],
      started: [expect.objectContaining({ turnId: 'om_queued', dispatchAttempt: 7 })],
    });
    expect(send.mock.calls.at(-1)?.[0]).toEqual({
      type: 'capture_identity', revision: 1, turnId: 'om_queued', dispatchAttempt: 7,
    });
    expect(harness.advance()).toBe(false);
    expect(send).toHaveBeenCalledTimes(3);
  });
});

describe('V3 capture await boundaries (sequence 8)', () => {
  type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: Error) => void };
  function deferred<T>(): Deferred<T> {
    let resolve!: (v: T) => void; let reject!: (e: Error) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }
  async function settle(): Promise<void> {
    for (let i = 0; i < 3; i += 1) {
      for (let j = 0; j < 5; j += 1) await Promise.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }

  /** Pipe-path harness: first snapshot/upload deferred, later ones immediate. */
  function pipeHarness(frame = 'same-pixels') {
    const snapshots: Array<Deferred<any>> = [];
    const uploads: Array<Deferred<string>> = [];
    let deferSnapshots = 1;
    let deferUploads = 0;
    const send = vi.fn();
    const snapshotToPng = vi.fn(() => {
      if (deferSnapshots > 0) { deferSnapshots -= 1; const d = deferred<any>(); snapshots.push(d); return d.promise; }
      return Promise.resolve({ ansi: frame, png: Buffer.from('fresh'), content: frame });
    });
    const uploadImageBuffer = vi.fn((_a: string, _b: string, png: Buffer) => {
      if (deferUploads > 0) { deferUploads -= 1; const d = deferred<string>(); uploads.push(d); return d.promise; }
      return Promise.resolve(`img_${png.toString()}`);
    });
    const harness = executeProductionCapture({
      logScreenshotSkip: vi.fn(), snapshotToPng, backend: {}, renderCols: 80, renderRows: 24,
      renderer: null, createHash: vi.fn(), clamp: vi.fn(), captureToPng: vi.fn(), uploadImageBuffer,
      logError: vi.fn(), log: vi.fn(), projectedRuntimeScreenStatus: () => 'working', send,
      classifyScreenUsageLimit: () => ({ status: 'working' }),
      currentBotmuxTurnId: 'turn_a', currentBotmuxDispatchAttempt: 1,
    });
    return {
      harness, snapshots, uploads, send, uploadImageBuffer, snapshotToPng,
      deferNextUpload: () => { deferUploads += 1; },
    };
  }

  it.each([
    ['turn change', (h: CaptureHarness) => h.setTurn('turn_b', 1), { turnId: 'turn_b', dispatchAttempt: 1 }],
    ['attempt change', (h: CaptureHarness) => h.setTurn('turn_a', 2), { turnId: 'turn_a', dispatchAttempt: 2 }],
    ['show-hide-show', (h: CaptureHarness) => { h.applyDisplayMode('hidden'); h.applyDisplayMode('screenshot'); }, { turnId: 'turn_a', dispatchAttempt: 1 }],
  ])('during the snapshot await (%s), unchanged pixels: old identity is cancelled before upload, new identity sends', async (_label, change, expected) => {
    const t = pipeHarness('same-pixels');
    // The terminal already showed these exact pixels under the old identity.
    t.harness.setLastHash('0:0:same-pixels');
    const pending = t.harness.captureAndUpload();
    change(t.harness);
    t.snapshots[0].resolve({ ansi: 'same-pixels', png: Buffer.from('stale'), content: 'same-pixels' });
    await pending;
    await settle();
    expect(t.uploadImageBuffer.mock.calls.map(c => (c[2] as Buffer).toString())).not.toContain('stale');
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.send.mock.calls[0][0]).toMatchObject({ ...expected, captureRevision: t.harness.revision() });
  });

  it('during the upload await (turn change): old frame not sent, new identity sends', async () => {
    const t = pipeHarness('same-pixels');
    t.deferNextUpload();
    const pending = t.harness.captureAndUpload();
    t.snapshots[0].resolve({ ansi: 'same-pixels', png: Buffer.from('a-frame'), content: 'same-pixels' });
    await Promise.resolve(); await Promise.resolve();
    expect(t.uploads).toHaveLength(1);
    t.harness.setTurn('turn_b', 1);
    t.uploads[0].resolve('img_a_frame');
    await pending;
    await settle();
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.send.mock.calls[0][0]).toMatchObject({ turnId: 'turn_b', captureRevision: 1 });
    expect(t.send.mock.calls[0][0].imageKey).not.toBe('img_a_frame');
  });

  it('during the fallback render await: stale render is cancelled and the new identity sends', async () => {
    const renders: Array<Deferred<Buffer>> = [];
    const send = vi.fn();
    const uploadImageBuffer = vi.fn(async (_a: string, _b: string, png: Buffer) => `img_${png.toString()}`);
    const { createHash } = await import('node:crypto');
    const harness = executeProductionCapture({
      logScreenshotSkip: vi.fn(),
      snapshotToPng: vi.fn(async () => null),
      backend: {}, renderCols: 80, renderRows: 24,
      renderer: { xterm: { buffer: { active: { baseY: 0 } }, cols: 80, rows: 24 }, rawSnapshot: () => 'pty-pixels' },
      createHash, clamp: (v: number) => v,
      captureToPng: vi.fn(() => {
        if (renders.length === 0) { const d = deferred<Buffer>(); renders.push(d); return d.promise; }
        return Promise.resolve(Buffer.from('fresh-render'));
      }),
      uploadImageBuffer, logError: vi.fn(), log: vi.fn(),
      projectedRuntimeScreenStatus: () => 'working', send,
      classifyScreenUsageLimit: () => ({ status: 'working' }),
      currentBotmuxTurnId: 'turn_a', currentBotmuxDispatchAttempt: undefined,
    });
    const pending = harness.captureAndUpload();
    await Promise.resolve(); await Promise.resolve();
    expect(renders).toHaveLength(1);
    harness.setTurn('turn_raw', undefined);
    renders[0].resolve(Buffer.from('stale-render'));
    await pending;
    await settle();
    expect(uploadImageBuffer.mock.calls.map(c => (c[2] as Buffer).toString())).not.toContain('stale-render');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ imageKey: 'img_fresh-render', turnId: 'turn_raw', captureRevision: 1 });
  });

  it('hidden during the snapshot: nothing uploads, sends or recaptures', async () => {
    const t = pipeHarness('px');
    const pending = t.harness.captureAndUpload();
    t.harness.applyDisplayMode('hidden');
    t.snapshots[0].resolve({ ansi: 'px', png: Buffer.from('stale'), content: 'px' });
    await pending;
    await settle();
    expect(t.uploadImageBuffer).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
    expect(t.snapshotToPng).toHaveBeenCalledTimes(1);
  });

  it('fallback hash binds the renderer grid: identical text after a resize is a new frame', async () => {
    // rawSnapshot() trims trailing spaces, so a grid resize that leaves the
    // visible text unchanged still must not be deduped away. The pipe snapshot
    // path already prefixes cols x rows; the long-lived renderer path must match.
    const { createHash } = await import('node:crypto');
    const send = vi.fn();
    const uploadImageBuffer = vi.fn(async () => 'img_grid');
    const term = { cols: 80, rows: 24, buffer: { active: { baseY: 0 } } };
    const harness = executeProductionCapture({
      logScreenshotSkip: vi.fn(),
      snapshotToPng: vi.fn(async () => null),
      backend: {}, renderCols: 80, renderRows: 24,
      renderer: { xterm: term, rawSnapshot: () => 'same visible text' },
      createHash, clamp: (v: number) => v,
      captureToPng: vi.fn(async () => Buffer.from('png')),
      uploadImageBuffer, logError: vi.fn(), log: vi.fn(),
      projectedRuntimeScreenStatus: () => 'working', send,
      classifyScreenUsageLimit: () => ({ status: 'working' }),
      currentBotmuxTurnId: undefined, currentBotmuxDispatchAttempt: undefined,
    });

    await harness.captureAndUpload();
    expect(uploadImageBuffer).toHaveBeenCalledTimes(1);
    expect(harness.lastHash()).toContain('80x24:');

    // A writable web resize syncs the headless renderer to the wider grid while
    // the trimmed snapshot text is identical; the resized frame must upload.
    term.cols = 211;
    await harness.captureAndUpload();
    expect(uploadImageBuffer).toHaveBeenCalledTimes(2);
    expect(harness.lastHash()).toContain('211x24:');
  });

  it('an old upload failing after an identity change neither restores its key over the new one nor blocks the new frame', async () => {
    const t = pipeHarness('px');
    t.deferNextUpload();
    const pending = t.harness.captureAndUpload();
    t.snapshots[0].resolve({ ansi: 'px', png: Buffer.from('old'), content: 'px' });
    await Promise.resolve(); await Promise.resolve();
    expect(t.uploads).toHaveLength(1);
    t.harness.setTurn('turn_b', 1);
    t.uploads[0].reject(new Error('token timeout'));
    await pending;
    await settle();
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.send.mock.calls[0][0]).toMatchObject({ turnId: 'turn_b', captureRevision: 1 });
    expect(t.harness.lastHash()).toBe('1:0:80x24:px');
  });
});

// ─── Ported from Alex's R2 review (capture) ───────────────────────────────

describe('R2 turn-only capture acceptance', () => {
  it('R2 capture acceptance: a turn change without a display reset must deliver unchanged current pixels to the new card', async () => {
    let resolveSnapshot!: (value: any) => void;
    let snapshots = 0;
    const send = vi.fn();
    const snapshotToPng = vi.fn(() => ++snapshots === 1
      ? new Promise(resolve => { resolveSnapshot = resolve; })
      : Promise.resolve({ ansi: 'prior-frame', png: Buffer.from('new'), content: 'prior-frame' }));
    const uploadImageBuffer = vi.fn(async () => 'img_uploaded');
    const harness = executeProductionCapture({ logScreenshotSkip: vi.fn(), snapshotToPng, backend: {}, renderCols: 80, renderRows: 24, renderer: null, createHash: vi.fn(), clamp: vi.fn(), captureToPng: vi.fn(), uploadImageBuffer, logError: vi.fn(), log: vi.fn(), projectedRuntimeScreenStatus: () => 'working', send, classifyScreenUsageLimit: () => ({ status: 'working' }), currentBotmuxTurnId: 'old_turn', currentBotmuxDispatchAttempt: 1 });
    // Alex's original fixture, unchanged: the prior hash is a bare pixel hash.
    harness.setLastHash('prior-frame');
    const pending = harness.captureAndUpload();
    harness.setTurn('new_turn', 1);
    resolveSnapshot({ ansi: 'intermediate-old-frame', png: Buffer.from('old'), content: 'intermediate-old-frame' });
    await pending;
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(snapshotToPng).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ turnId: 'new_turn' }));
  });

  it('re-uploads unchanged ANSI once the canvas grid changes (a resized adopted pane)', async () => {
    let grid = { cols: 200, rows: 50 };
    const uploadImageBuffer = vi.fn(async () => 'img');
    const harness = executeProductionCapture({
      logScreenshotSkip: vi.fn(),
      snapshotToPng: vi.fn(async () => ({
        ansi: 'same-pixels', png: Buffer.from('png'), content: 'same-pixels', ...grid,
      })),
      backend: {},
      renderCols: 80,
      renderRows: 24,
      renderer: null,
      createHash: vi.fn(),
      clamp: vi.fn(),
      captureToPng: vi.fn(),
      uploadImageBuffer,
      logError: vi.fn(),
      log: vi.fn(),
      projectedRuntimeScreenStatus: () => 'working',
      send: vi.fn(),
      classifyScreenUsageLimit: () => ({ status: 'working' }),
      currentBotmuxTurnId: 'turn_1',
      currentBotmuxDispatchAttempt: 1,
    });

    await harness.captureAndUpload();
    await harness.captureAndUpload();
    expect(uploadImageBuffer).toHaveBeenCalledOnce();

    // Same pane text, but the user resized the pane: a different picture.
    grid = { cols: 213, rows: 58 };
    await harness.captureAndUpload();
    expect(uploadImageBuffer).toHaveBeenCalledTimes(2);
    expect(harness.lastHash()).toBe('0:0:213x58:same-pixels');
  });

  it('delivers unchanged-pixel native proof, episode, and expiry edges and dedups repeats', async () => {
    const send = vi.fn();
    const uploadImageBuffer = vi.fn(async () => `img_${uploadImageBuffer.mock.calls.length}`);
    let currentClassification: any = {
      status: 'limited',
      usageLimit: {
        limited: true, kind: 'usage', retryAtMs: 100_000, retryLabel: '1m', retryReady: false,
        source: 'antigravity-native-log', nativeEpisodeKey: 'log:ep-1',
      },
    };
    const harness = executeProductionCapture({
      logScreenshotSkip: vi.fn(),
      snapshotToPng: vi.fn(async () => ({ ansi: 'static-banner', png: Buffer.from('png'), content: 'static-banner' })),
      backend: {},
      renderCols: 80,
      renderRows: 24,
      cliAdapter: { id: 'antigravity' },
      renderer: null,
      createHash: vi.fn(),
      clamp: vi.fn(),
      captureToPng: vi.fn(),
      uploadImageBuffer,
      logError: vi.fn(),
      log: vi.fn(),
      projectedRuntimeScreenStatus: () => 'idle',
      send,
      classifyScreenUsageLimit: () => currentClassification,
      currentBotmuxTurnId: 'turn_1',
    });

    await harness.captureAndUpload();
    await harness.captureAndUpload();
    expect(send).toHaveBeenCalledTimes(1);

    // Late directFailure proof arrives on identical pixels -> emits once, then dedups.
    currentClassification = {
      status: 'limited',
      usageLimit: { ...currentClassification.usageLimit, directFailure: true },
    };
    await harness.captureAndUpload();
    await harness.captureAndUpload();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0].usageLimit.directFailure).toBe(true);

    // Native quota expires on identical pixels -> emits once, then dedups!
    currentClassification = {
      status: 'idle',
      expiredAntigravityQuota: { ...currentClassification.usageLimit, retryReady: true },
    };
    await harness.captureAndUpload();
    await harness.captureAndUpload();
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2][0].expiredAntigravityQuota.nativeEpisodeKey).toBe('log:ep-1');
  });

  it('reopens unchanged Error-ID-less quota screenshots on new turn or direct Web Terminal input, and drops stale mid-await input generation', async () => {
    const send = vi.fn();
    let resolveSnapshot: ((val: any) => void) | undefined;
    let resolveUpload: ((val: string) => void) | undefined;
    const uploadImageBuffer = vi.fn(() => new Promise<string>(resolve => { resolveUpload = resolve; }));
    const snapshotToPng = vi.fn(() => new Promise(resolve => { resolveSnapshot = resolve; }));

    const harness = executeProductionCapture({
      logScreenshotSkip: vi.fn(),
      snapshotToPng,
      backend: {},
      renderCols: 80,
      renderRows: 24,
      cliAdapter: { id: 'antigravity' },
      renderer: null,
      createHash: vi.fn(),
      clamp: vi.fn(),
      captureToPng: vi.fn(),
      uploadImageBuffer,
      logError: vi.fn(),
      log: vi.fn(),
      projectedRuntimeScreenStatus: () => 'idle',
      send,
      classifyScreenUsageLimit: () => ({
        status: 'limited',
        usageLimit: { limited: true, kind: 'usage', retryAtMs: 60_000, retryLabel: '1m', retryReady: false, relativeResetKey: 'usage:60000:' },
      }),
      currentBotmuxTurnId: 'turn_1',
    });

    // direct Web Terminal input during snapshot await cancels stale frame before upload!
    const p1 = harness.captureAndUpload();
    harness.bumpInputGeneration();
    resolveSnapshot!({ ansi: 'quota-1m', png: Buffer.from('png'), content: 'quota-1m' });
    await p1;
    expect(uploadImageBuffer).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    // direct Web Terminal input during upload await drops stale frame and does not send!
    const p2 = harness.captureAndUpload();
    resolveSnapshot!({ ansi: 'quota-1m', png: Buffer.from('png'), content: 'quota-1m' });
    await Promise.resolve();
    await Promise.resolve();
    harness.bumpInputGeneration();
    resolveUpload!('img_stale');
    await p2;
    expect(send).not.toHaveBeenCalled();

    // steady upload sends once, dedups repeat, then reopens on new input generation!
    const p3 = harness.captureAndUpload();
    resolveSnapshot!({ ansi: 'quota-1m', png: Buffer.from('png'), content: 'quota-1m' });
    await Promise.resolve();
    await Promise.resolve();
    resolveUpload!('img_ok_1');
    await p3;
    expect(send).toHaveBeenCalledTimes(1);

    const p4 = harness.captureAndUpload();
    resolveSnapshot!({ ansi: 'quota-1m', png: Buffer.from('png'), content: 'quota-1m' });
    await p4;
    expect(send).toHaveBeenCalledTimes(1);

    harness.bumpInputGeneration();
    const p5 = harness.captureAndUpload();
    resolveSnapshot!({ ansi: 'quota-1m', png: Buffer.from('png'), content: 'quota-1m' });
    await Promise.resolve();
    await Promise.resolve();
    resolveUpload!('img_ok_2');
    await p5;
    expect(send).toHaveBeenCalledTimes(2);
  });
});
