/**
 * Trust-dialog Enter deferral (C-3).
 *
 * Root cause: Codex 0.149's key handler is not ready the instant the trust
 * dialog renders, so a synchronous Enter lands in a dead input queue and is
 * silently dropped (upstream openai/codex#39487) — the confirmation never
 * submits until the ~20s submit_unconfirmed fallback. Production now sets
 * trustHandled synchronously (no re-entry) and defers the Enter by 400ms.
 *
 * worker.ts is a process entry point with no exports, so the handler under
 * test is extracted from source, transpiled, and evaluated with its module
 * level dependencies injected as globals.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { codexRestrictedGateOptionPresent } from '../src/core/cli-startup-blocker.js';

const workerSource = readFileSync(join(process.cwd(), 'src/worker.ts'), 'utf8');

type TrustHandler = (data: string) => boolean;

// The handler's free variables, injected as globals for the eval'd copy.
let trustHandledValue = false;
let restrictedGateHandledValue = false;
let invalidateEvidence: ReturnType<typeof vi.fn>;

function installGlobals(backend: unknown, workflow = false): void {
  const g = globalThis as Record<string, unknown>;
  Object.defineProperty(globalThis, 'trustHandled', {
    configurable: true,
    get: () => trustHandledValue,
    set: (v: boolean) => { trustHandledValue = v; },
  });
  Object.defineProperty(globalThis, 'restrictedFolderGateHandled', {
    configurable: true,
    get: () => restrictedGateHandledValue,
    set: (v: boolean) => { restrictedGateHandledValue = v; },
  });
  // Use the real, tested screen matcher rather than a stub.
  g.codexRestrictedGateOptionPresent = codexRestrictedGateOptionPresent;
  g.isWorkflowWorker = () => workflow;
  g.dismissAidenCodexUpdateDialog = () => false;
  g.noticeCodexModelMigrationDialog = () => {};
  g.lastInitConfig = {};
  g.log = () => {};
  g.backend = backend;
  // handleVisibleStartupInteraction 的延迟 Enter 现在会先作废旧准入截图证据
  invalidateEvidence = vi.fn();
  g.invalidatePromptReadinessEvidence = invalidateEvidence;
  // 围栏变量：延迟 Enter 回调校验 respawn 代际，eval 上下文需注入
  g.cliSpawnGeneration = 0;
  const patternMatch = workerSource.match(/const TRUST_DIALOG_PATTERN = (\/[^;]+\/);/);
  if (!patternMatch) throw new Error('TRUST_DIALOG_PATTERN not found in worker.ts');
  // eslint-disable-next-line no-new-func
  g.TRUST_DIALOG_PATTERN = new Function(`return ${patternMatch[1]};`)();
}

function extractTrustHandler(): TrustHandler {
  const start = workerSource.indexOf('function handleVisibleStartupInteraction(');
  if (start < 0) throw new Error('handleVisibleStartupInteraction not found in worker.ts');
  // Brace-match to the function's closing brace. Safe here: the function body
  // contains no braces inside strings, regexes, or comments.
  const bodyOpen = workerSource.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = bodyOpen; i < workerSource.length; i++) {
    const ch = workerSource[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) throw new Error('handleVisibleStartupInteraction brace match failed');
  const fnSource = workerSource.slice(start, end + 1);
  const { outputText } = ts.transpileModule(fnSource, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
  });
  // eslint-disable-next-line no-new-func
  return new Function(`${outputText}; return handleVisibleStartupInteraction;`)() as TrustHandler;
}

describe('trust dialog Enter deferral (Codex 0.149 key-handler race)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    trustHandledValue = false;
    restrictedGateHandledValue = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('leaves interactive trust decisions to the operator in a workflow', () => {
    const sendSpecialKeys = vi.fn();
    const write = vi.fn();
    installGlobals({ sendSpecialKeys, write }, true);
    expect(extractTrustHandler()('Do you trust this folder? Yes, I trust this folder')).toBe(false);
    vi.runAllTimers();
    expect(trustHandledValue).toBe(false);
    expect(sendSpecialKeys).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('marks trustHandled immediately but defers Enter by 400ms', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    const handler = extractTrustHandler();

    expect(handler('Do you trust this folder? Yes, continue')).toBe(true);
    expect(trustHandledValue, 'trustHandled is set synchronously to block re-entry').toBe(true);
    expect(sendSpecialKeys, 'Enter must not fire while the key handler is still warming up').not.toHaveBeenCalled();

    vi.advanceTimersByTime(399);
    expect(sendSpecialKeys).not.toHaveBeenCalled();
    expect(invalidateEvidence, 'invalidation must be deferred with the Enter, not scheduled early').not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(sendSpecialKeys).toHaveBeenCalledTimes(1);
    expect(sendSpecialKeys).toHaveBeenCalledWith('Enter');
    expect(invalidateEvidence).toHaveBeenCalledTimes(1);
  });

  it('recognizes the Codex 0.155 trust-dialog wording', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    const handler = extractTrustHandler();

    const screen = [
      'Trust this folder?',
      '› 1. Trust and continue',
      '  2. Quit',
      'Press enter to continue; esc to quit',
    ].join('\n');

    expect(handler(screen)).toBe(true);
    expect(trustHandledValue).toBe(true);
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys).toHaveBeenCalledWith('Enter');
  });

  it('does not re-enter when the same trust text arrives again within the window', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    const handler = extractTrustHandler();

    handler('Yes, I trust this folder');
    expect(handler('Yes, I trust this folder'), 'repeat match must be swallowed').toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(sendSpecialKeys, 'exactly one Enter for the whole dialog').toHaveBeenCalledTimes(1);
  });

  it('falls back to backend.write("\\r") when sendSpecialKeys is unavailable', () => {
    const write = vi.fn();
    installGlobals({ write });
    const handler = extractTrustHandler();

    handler('Yes, continue');
    expect(write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(400);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith('\r');
  });

  it('ignores output without trust text and schedules nothing', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    const handler = extractTrustHandler();

    expect(handler('ordinary startup output')).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('does not fire the deferred Enter after a respawn (generation fence)', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    const handler = extractTrustHandler();

    handler('Yes, continue');
    // 400ms 窗口内发生 respawn（cliSpawnGeneration 递增 + backend 替换）
    (globalThis as Record<string, unknown>).cliSpawnGeneration = 1;
    (globalThis as Record<string, unknown>).backend = { sendSpecialKeys: vi.fn() };
    vi.advanceTimersByTime(1_000);
    expect(sendSpecialKeys, '旧 timer 不得向新会话 backend 发 Enter').not.toHaveBeenCalled();
    expect(invalidateEvidence, 'respawn 围栏先返回，不得为未发生的写入作废证据').not.toHaveBeenCalled();
  });

  it('chooses "Open restricted" on the Codex 0.177 explicit-untrusted gate without granting trust', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    const handler = extractTrustHandler();
    const gate = [
      '  Folder access',
      '  /repo',
      '  Config, hooks, and exec policies from untrusted folders stay disabled.',
      '  Opening will not change saved trust.',
      '› 1. Open restricted',
      '  2. Back to Agent Command Center',
      '  enter continue · esc back · ^c quit',
    ].join('\n');

    expect(handler(gate)).toBe(true);
    expect(restrictedGateHandledValue, 'latch set synchronously to block re-entry').toBe(true);
    expect(trustHandledValue, 'must not take the trust-granting branch').toBe(false);
    expect(sendSpecialKeys).not.toHaveBeenCalled();
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys).toHaveBeenCalledTimes(1);
    expect(sendSpecialKeys).toHaveBeenCalledWith('Enter');
  });

  it('fires exactly one Enter for the restricted gate across repeated chunks', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    const handler = extractTrustHandler();
    const optionChunk = '› 1. Open restricted';
    expect(handler(optionChunk)).toBe(true);
    expect(handler(optionChunk)).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(sendSpecialKeys).toHaveBeenCalledTimes(1);
  });

  it('does not auto-answer the restricted gate in a workflow (reports it to the pool instead)', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys }, true);
    const handler = extractTrustHandler();
    expect(handler('Folder access\n› 1. Open restricted')).toBe(false);
    vi.runAllTimers();
    expect(restrictedGateHandledValue).toBe(false);
    expect(sendSpecialKeys).not.toHaveBeenCalled();
  });
});
