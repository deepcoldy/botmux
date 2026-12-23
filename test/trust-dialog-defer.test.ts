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
import { codexRestrictedGateOptionPresent, codexRestrictedGateReadyToConfirm } from '../src/core/cli-startup-blocker.js';
import { inspectClaudeFolderTrustDialog } from '../src/core/claude-trust-dialog.js';
import { stripAnsiScreenText } from '../src/utils/idle-detector.js';
import { isCodexFamilyCliId } from '../src/adapters/cli/types.js';

const workerSource = readFileSync(join(process.cwd(), 'src/worker.ts'), 'utf8');

type TrustHandler = (data: string) => boolean;

const RESTRICTED_GATE = [
  '  Folder access',
  '  /repo',
  '  Config, hooks, and exec policies from untrusted folders stay disabled.',
  '  Opening will not change saved trust.',
  '› 1. Open restricted',
  '  2. Back to Agent Command Center',
  '  enter continue · esc back · ^c quit',
].join('\n');

// The dangerous variant Kimi flagged: "Open restricted" is option 2 and is NOT
// highlighted, so Enter would confirm the highlighted trust row.
const TRUST_WITH_RESTRICTED_OPTION = [
  '  Folder access',
  '  Do you trust the contents of this directory?',
  '› 1. Trust and continue',
  '  2. Open restricted',
].join('\n');

const CLAUDE_HOME_NO = [
  'Trust this folder?',
  '/Users/macos',
  'Files here can run code without asking. Learn more',
  '❯ No, exit',
  '  Yes, I trust this folder',
  'enter to confirm · esc to cancel',
].join('\n');
const CLAUDE_HOME_YES = CLAUDE_HOME_NO.replace('❯ No, exit', '  No, exit').replace('  Yes, I trust this folder', '❯ Yes, I trust this folder');
const CLAUDE_ORDINARY_YES = [
  'Quick safety check: Is this a project you created or one you trust?',
  '/workspace/repo',
  '❯ 1. Yes, I trust this folder',
  '  2. No, exit',
].join('\n');

// The handler's free variables, injected as globals for the eval'd copy.
let trustHandledValue = false;
let claudePendingValue = false;
let claudeAwaitYesValue = false;
let claudeExplicitlyDenied = false;
let restrictedGateHandledValue = false;
let restrictedArmedValue = false;
let authoritativeScreen = RESTRICTED_GATE;
let mutationAuthoritative = true;
let invalidateEvidence: ReturnType<typeof vi.fn>;

function installGlobals(backend: unknown, workflow = false, cliId = 'codex'): void {
  const g = globalThis as Record<string, unknown>;
  Object.defineProperty(globalThis, 'trustHandled', {
    configurable: true,
    get: () => trustHandledValue,
    set: (v: boolean) => { trustHandledValue = v; },
  });
  Object.defineProperty(globalThis, 'claudeTrustConfirmPending', {
    configurable: true,
    get: () => claudePendingValue,
    set: (v: boolean) => { claudePendingValue = v; },
  });
  Object.defineProperty(globalThis, 'claudeTrustAwaitYes', {
    configurable: true,
    get: () => claudeAwaitYesValue,
    set: (v: boolean) => { claudeAwaitYesValue = v; },
  });
  Object.defineProperty(globalThis, 'restrictedFolderGateHandled', {
    configurable: true,
    get: () => restrictedGateHandledValue,
    set: (v: boolean) => { restrictedGateHandledValue = v; },
  });
  Object.defineProperty(globalThis, 'restrictedGateConfirmPending', {
    configurable: true,
    get: () => restrictedArmedValue,
    set: (v: boolean) => { restrictedArmedValue = v; },
  });
  // Use the real, tested screen matchers / cli guard rather than stubs.
  g.codexRestrictedGateOptionPresent = codexRestrictedGateOptionPresent;
  g.codexRestrictedGateReadyToConfirm = codexRestrictedGateReadyToConfirm;
  g.inspectClaudeFolderTrustDialog = inspectClaudeFolderTrustDialog;
  g.stripAnsiScreenText = stripAnsiScreenText;
  g.hasExplicitClaudeFolderTrustDenial = () => claudeExplicitlyDenied;
  g.homedir = () => '/Users/macos';
  g.realpathSync = (path: string) => path;
  g.activeClaudeStateJsonPath = '/tmp/test-claude.json';
  g.cliAdapter = { claudeStateJsonPath: '/tmp/test-claude.json' };
  g.CLAUDE_HOME_TRUST_RECHECK_MS = 150;
  g.CLAUDE_TRUST_MAX_TICKS = 20;
  g.isCodexFamilyCliId = isCodexFamilyCliId;
  // Evidence-authority gates the production timer consults before sending.
  g.backendScreenEvidenceIsAuthoritativeForMutation = () => mutationAuthoritative;
  g.isRemoteBackendType = (type: string | undefined) => type === 'remote-runner';
  // The deferred Enter re-captures the authoritative viewport; tests drive it.
  g.captureBackendScreen = () => authoritativeScreen;
  g.isWorkflowWorker = () => workflow;
  g.dismissAidenCodexUpdateDialog = () => false;
  g.noticeCodexModelMigrationDialog = () => {};
  g.lastInitConfig = { cliId };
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
    claudePendingValue = false;
    claudeExplicitlyDenied = false;
    restrictedGateHandledValue = false;
    restrictedArmedValue = false;
    authoritativeScreen = RESTRICTED_GATE;
    mutationAuthoritative = true;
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

  it('arms on the gate but sends Enter only after the authoritative screen recheck confirms the highlighted default', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    const handler = extractTrustHandler();

    expect(handler(RESTRICTED_GATE)).toBe(true);
    expect(restrictedArmedValue, 'a confirmation timer is pending').toBe(true);
    expect(restrictedGateHandledValue, 'handled is set only once the key is sent').toBe(false);
    expect(trustHandledValue, 'must not take the trust-granting branch').toBe(false);
    expect(sendSpecialKeys).not.toHaveBeenCalled();
    vi.advanceTimersByTime(400);
    expect(restrictedGateHandledValue).toBe(true);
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

  it('does not send Enter when a human moved off the gate within the 400 ms window', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    const handler = extractTrustHandler();
    handler(RESTRICTED_GATE);
    // Operator pressed a key / the screen redrew to the composer before the timer.
    authoritativeScreen = '› Ask Codex to do anything\nGPT default · /repo';
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys).not.toHaveBeenCalled();
    expect(restrictedGateHandledValue).toBe(false);
    expect(restrictedArmedValue, 'pending clears so a later real gate can re-arm').toBe(false);
  });

  it('does not send Enter when "Open restricted" is the unhighlighted option 2 (Enter would grant trust)', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    const handler = extractTrustHandler();
    // The chunk merely quotes the label; the authoritative screen shows the
    // highlighted default is "Trust and continue".
    handler('2. Open restricted');
    authoritativeScreen = TRUST_WITH_RESTRICTED_OPTION;
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('does not send Enter on an ordinary post-startup menu that lists Open restricted', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    const handler = extractTrustHandler();
    handler('Here are the menu entries:\n1. Open restricted');
    authoritativeScreen = 'Here are the menu entries:\n1. Open restricted';
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('does not arm for a non-Codex CLI even if its screen quotes the label', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys }, false, 'claude-code');
    const handler = extractTrustHandler();
    expect(handler(RESTRICTED_GATE)).toBe(false);
    vi.runAllTimers();
    expect(restrictedArmedValue).toBe(false);
    expect(sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('does not send keys on a user-owned adopted pane', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    (globalThis as Record<string, unknown>).lastInitConfig = { cliId: 'codex', adoptMode: true };
    const handler = extractTrustHandler();
    expect(handler(RESTRICTED_GATE)).toBe(false);
    vi.runAllTimers();
    expect(restrictedArmedValue).toBe(false);
    expect(sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('does not fire the deferred restricted Enter after a generation change', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    const handler = extractTrustHandler();
    handler(RESTRICTED_GATE);
    (globalThis as Record<string, unknown>).cliSpawnGeneration = 1;
    vi.advanceTimersByTime(1_000);
    expect(sendSpecialKeys, 'stale timer must not enter a newer generation').not.toHaveBeenCalled();
  });

  it('does not fire the deferred restricted Enter after the backend is replaced', () => {
    const first = vi.fn();
    const second = vi.fn();
    installGlobals({ sendSpecialKeys: first });
    const handler = extractTrustHandler();
    handler(RESTRICTED_GATE);
    (globalThis as Record<string, unknown>).backend = { sendSpecialKeys: second };
    vi.advanceTimersByTime(1_000);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
  });

  it('keeps a stale generation timer from clearing the new generation pending or double-confirming', () => {
    // Kimi R2 overlap: gen0 arms; respawn to gen1 (teardown clears pending, gen
    // bumps, backend swaps) which arms again; the gen0 timer fires first and
    // must not clear gen1's pending, so a repeated chunk cannot arm a 2nd Enter.
    const oldSend = vi.fn();
    const newSend = vi.fn();
    installGlobals({ sendSpecialKeys: oldSend });
    const handler = extractTrustHandler();

    handler(RESTRICTED_GATE); // gen0 arm, timer due at 400
    expect(restrictedArmedValue).toBe(true);

    vi.advanceTimersByTime(40); // respawn at ~40ms
    (globalThis as Record<string, unknown>).restrictedGateConfirmPending = false; // teardown reset
    (globalThis as Record<string, unknown>).cliSpawnGeneration = 1;
    (globalThis as Record<string, unknown>).backend = { sendSpecialKeys: newSend };

    handler(RESTRICTED_GATE); // gen1 arm, timer due at 440
    expect(restrictedArmedValue).toBe(true);

    vi.advanceTimersByTime(360); // t=400: gen0 timer fires
    expect(restrictedArmedValue, 'stale timer must not clear the new gen pending').toBe(true);
    expect(newSend).not.toHaveBeenCalled();

    handler(RESTRICTED_GATE); // repeated gen1 chunk while pending
    vi.advanceTimersByTime(40); // t=440: gen1 timer fires
    expect(newSend).toHaveBeenCalledTimes(1);
    expect(newSend).toHaveBeenCalledWith('Enter');

    vi.advanceTimersByTime(2_000);
    expect(newSend).toHaveBeenCalledTimes(1);
    expect(oldSend).not.toHaveBeenCalled();
  });

  it('does not send Enter from a non-authoritative ZMX historical snapshot', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    mutationAuthoritative = false;
    // The historical viewport contains the old gate even though the live screen
    // is already the composer; the authority gate must refuse to act on it.
    authoritativeScreen = `${RESTRICTED_GATE}\n› Ask Codex to do anything`;
    const handler = extractTrustHandler();
    handler(RESTRICTED_GATE);
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('does not send Enter for a remote backend without a local authoritative viewport', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    (globalThis as Record<string, unknown>).lastInitConfig = { cliId: 'codex', backendType: 'remote-runner' };
    const handler = extractTrustHandler();
    handler(RESTRICTED_GATE);
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('confirms a wrapped (80-column) authoritative gate', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    const wrapped = readFileSync(
      join(process.cwd(), 'test/fixtures/startup-blockers/codex-0.177-folder-access-restricted-w80.txt'),
      'utf8',
    );
    authoritativeScreen = wrapped;
    const handler = extractTrustHandler();
    handler(wrapped);
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys).toHaveBeenCalledTimes(1);
  });

  it('can re-arm after a failed recheck and then confirm a later real gate', () => {
    const sendSpecialKeys = vi.fn();
    installGlobals({ sendSpecialKeys });
    const handler = extractTrustHandler();
    handler(RESTRICTED_GATE);
    authoritativeScreen = '› Ask Codex to do anything';
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys).not.toHaveBeenCalled();

    authoritativeScreen = RESTRICTED_GATE;
    expect(handler(RESTRICTED_GATE)).toBe(true);
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys).toHaveBeenCalledTimes(1);
    expect(sendSpecialKeys).toHaveBeenCalledWith('Enter');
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

describe('Claude home-folder trust confirmation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    trustHandledValue = false;
    claudePendingValue = false;
    claudeAwaitYesValue = false;
    claudeExplicitlyDenied = false;
    restrictedGateHandledValue = false;
    restrictedArmedValue = false;
    authoritativeScreen = CLAUDE_HOME_NO;
    mutationAuthoritative = true;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function installClaude(backend: unknown, config: Record<string, unknown> = {}, workflow = false): void {
    installGlobals(backend, workflow, 'claude-code');
    (globalThis as Record<string, unknown>).lastInitConfig = {
      cliId: 'claude-code', workingDir: '/Users/macos', ...config,
    };
  }

  it('confirms an ordinary dialog from the authoritative viewport without sending Down', () => {
    const sendSpecialKeys = vi.fn();
    installClaude({ sendSpecialKeys }, { workingDir: '/workspace/repo' });
    authoritativeScreen = CLAUDE_ORDINARY_YES;
    const handler = extractTrustHandler();
    expect(handler('Yes, I trust this folder')).toBe(true);
    vi.advanceTimersByTime(399);
    expect(sendSpecialKeys).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(sendSpecialKeys.mock.calls).toEqual([['Enter']]);
    expect(trustHandledValue).toBe(true);
  });

  it('moves the reversed home default with Down, recaptures, then confirms Yes', () => {
    const sendSpecialKeys = vi.fn((key: string) => {
      if (key === 'Down') authoritativeScreen = CLAUDE_HOME_YES;
    });
    installClaude({ sendSpecialKeys });
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    expect(handler(CLAUDE_HOME_NO)).toBe(true);
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down']]);
    expect(claudePendingValue).toBe(true);
    expect(trustHandledValue).toBe(false);
    vi.advanceTimersByTime(149);
    expect(sendSpecialKeys).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down'], ['Enter']]);
    expect(claudePendingValue).toBe(false);
    expect(trustHandledValue).toBe(true);
  });

  it('does not treat an operator-selected HOME Yes before the first timer as our own Down', () => {
    const sendSpecialKeys = vi.fn();
    installClaude({ sendSpecialKeys });
    authoritativeScreen = CLAUDE_HOME_YES;
    const handler = extractTrustHandler();
    expect(handler(CLAUDE_HOME_YES)).toBe(true);
    vi.advanceTimersByTime(550);
    expect(sendSpecialKeys).not.toHaveBeenCalled();
    expect(claudePendingValue).toBe(false);
    expect(trustHandledValue).toBe(false);
  });

  it('does not confirm when the HOME dialog is replaced by an ordinary folder after Down', () => {
    const sendSpecialKeys = vi.fn();
    installClaude({ sendSpecialKeys });
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    handler(CLAUDE_HOME_NO);
    vi.advanceTimersByTime(400);
    authoritativeScreen = CLAUDE_ORDINARY_YES;
    vi.advanceTimersByTime(150);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down']]);
    expect(trustHandledValue).toBe(false);
  });

  it('fails closed without Enter when Down does not move the selection', () => {
    const sendSpecialKeys = vi.fn();
    installClaude({ sendSpecialKeys });
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    handler(CLAUDE_HOME_NO);
    // Advance past the 400ms arm + all six 150ms post-Down rechecks.
    vi.advanceTimersByTime(400 + 20 * 150 + 50);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down']]);
    expect(trustHandledValue).toBe(false);
    expect(claudePendingValue, 'retry window exhausted releases the arm').toBe(false);
  });

  it('fails closed when the operator leaves the dialog after Down', () => {
    const sendSpecialKeys = vi.fn(() => { authoritativeScreen = '❯ Ask Claude anything'; });
    installClaude({ sendSpecialKeys });
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    handler(CLAUDE_HOME_NO);
    vi.advanceTimersByTime(550);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down']]);
    expect(trustHandledValue).toBe(false);
  });

  it('moves the reversed default with Down and confirms Yes for a non-home folder', () => {
    // Real Claude Code 2.1.357 renders the No-first form for normal folders too.
    const sendSpecialKeys = vi.fn((key: string) => {
      if (key === 'Down') authoritativeScreen = CLAUDE_HOME_YES.replace('/Users/macos', '/workspace/repo');
    });
    installClaude({ sendSpecialKeys }, { workingDir: '/workspace/repo' });
    authoritativeScreen = CLAUDE_HOME_NO.replace('/Users/macos', '/workspace/repo');
    const handler = extractTrustHandler();
    handler('Yes, I trust this folder');
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down']]);
    vi.advanceTimersByTime(150);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down'], ['Enter']]);
    expect(trustHandledValue).toBe(true);
  });

  it('sends Down for a non-home reversed dialog but withholds Enter if Yes is not proven', () => {
    const sendSpecialKeys = vi.fn();
    installClaude({ sendSpecialKeys }, { workingDir: '/workspace/repo' });
    authoritativeScreen = CLAUDE_HOME_NO.replace('/Users/macos', '/workspace/repo');
    const handler = extractTrustHandler();
    handler('Yes, I trust this folder');
    vi.advanceTimersByTime(550);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down']]);
    expect(trustHandledValue).toBe(false);
  });

  it('never auto-confirms an explicitly denied folder', () => {
    const sendSpecialKeys = vi.fn();
    installClaude({ sendSpecialKeys });
    claudeExplicitlyDenied = true;
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    expect(handler(CLAUDE_HOME_NO)).toBe(false);
    vi.runAllTimers();
    expect(sendSpecialKeys).not.toHaveBeenCalled();
    expect(claudePendingValue).toBe(false);
  });

  it('rechecks an explicit denial after Down and withholds Enter', () => {
    const sendSpecialKeys = vi.fn((key: string) => {
      if (key === 'Down') {
        authoritativeScreen = CLAUDE_HOME_YES;
        claudeExplicitlyDenied = true;
      }
    });
    installClaude({ sendSpecialKeys });
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    handler(CLAUDE_HOME_NO);
    vi.advanceTimersByTime(550);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down']]);
    expect(trustHandledValue).toBe(false);
  });

  it('confirms HOME after a slow repaint that lands Yes just after the first 150ms check', () => {
    const sendSpecialKeys = vi.fn();
    installClaude({ sendSpecialKeys });
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    handler(CLAUDE_HOME_NO);
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down']]);
    // First post-Down capture at +150ms is still the No frame (slow redraw).
    vi.advanceTimersByTime(150);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down']]);
    // The Yes frame repaints later and arrives as a new chunk.
    authoritativeScreen = CLAUDE_HOME_YES;
    handler(CLAUDE_HOME_YES);
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down'], ['Enter']]);
    expect(trustHandledValue).toBe(true);
  });

  it('confirms a HOME Yes frame that arrives after the Down recheck window via the retained await-Yes phase', () => {
    const sendSpecialKeys = vi.fn();
    installClaude({ sendSpecialKeys });
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    handler(CLAUDE_HOME_NO);
    // Let the whole bounded recheck window elapse while the screen stays No.
    vi.advanceTimersByTime(400 + 20 * 150 + 50);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down']]);
    expect(claudePendingValue).toBe(false);
    expect(claudeAwaitYesValue, 'our Down phase is retained').toBe(true);
    // The slow repaint finally lands as a fresh Yes chunk after the window.
    authoritativeScreen = CLAUDE_HOME_YES;
    handler(CLAUDE_HOME_YES);
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down'], ['Enter']]);
    expect(trustHandledValue).toBe(true);
  });

  it('keeps the await-Yes phase across a duplicate No frame after the recheck window and still confirms the late Yes', () => {
    const sendSpecialKeys = vi.fn();
    installClaude({ sendSpecialKeys });
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    handler(CLAUDE_HOME_NO);
    // Exhaust the bounded post-Down window while the screen stays No.
    vi.advanceTimersByTime(400 + 20 * 150 + 50);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down']]);
    // A duplicate same-No frame re-arms; its 400ms tick still sees No.
    handler(CLAUDE_HOME_NO);
    vi.advanceTimersByTime(400);
    expect(claudeAwaitYesValue, 'a same-dialog No frame must not clear await-Yes').toBe(true);
    // The slow Yes finally paints.
    authoritativeScreen = CLAUDE_HOME_YES;
    handler(CLAUDE_HOME_YES);
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down'], ['Enter']]);
    expect(trustHandledValue).toBe(true);
  });

  it('retries the initial check after a one-time capture failure even with no new frame', () => {
    const sendSpecialKeys = vi.fn();
    installClaude({ sendSpecialKeys }, { workingDir: '/workspace/repo' });
    authoritativeScreen = CLAUDE_ORDINARY_YES;
    let captureCalls = 0;
    (globalThis as Record<string, unknown>).captureBackendScreen = () => {
      captureCalls += 1;
      if (captureCalls === 1) throw new Error('tmux capture-pane transient failure');
      return CLAUDE_ORDINARY_YES;
    };
    const handler = extractTrustHandler();
    handler('Yes, I trust this folder');
    // First 400ms tick hits the injected throw; the bounded retry confirms.
    vi.advanceTimersByTime(400 + 400);
    expect(sendSpecialKeys).toHaveBeenCalledWith('Enter');
    expect(trustHandledValue).toBe(true);
  });

  it('retries the initial check when the first capture is an empty/blank string then recovers', () => {
    const sendSpecialKeys = vi.fn();
    installClaude({ sendSpecialKeys }, { workingDir: '/workspace/repo' });
    let captureCalls = 0;
    (globalThis as Record<string, unknown>).captureBackendScreen = () => {
      captureCalls += 1;
      return captureCalls === 1 ? '   \n  ' : CLAUDE_ORDINARY_YES;
    };
    const handler = extractTrustHandler();
    handler('Yes, I trust this folder');
    // First tick captures blank (a transient redraw); a later tick recovers.
    vi.advanceTimersByTime(400 + 400);
    expect(captureCalls).toBeGreaterThanOrEqual(2);
    expect(sendSpecialKeys).toHaveBeenCalledWith('Enter');
    expect(trustHandledValue).toBe(true);
  });

  it('keeps await-Yes when a post-Down capture is empty and confirms the recovered Yes', () => {
    const sendSpecialKeys = vi.fn();
    installClaude({ sendSpecialKeys });
    let captureCalls = 0;
    (globalThis as Record<string, unknown>).captureBackendScreen = () => {
      captureCalls += 1;
      if (captureCalls === 1) return CLAUDE_HOME_NO; // initial
      if (captureCalls === 2) return '';             // first post-Down blank
      return CLAUDE_HOME_YES;                        // retry recovers
    };
    const handler = extractTrustHandler();
    handler(CLAUDE_HOME_NO);
    vi.advanceTimersByTime(550); // initial Down + first post-Down blank capture
    expect(sendSpecialKeys.mock.calls).toEqual([['Down']]);
    expect(claudeAwaitYesValue, 'a blank capture must not clear the Down phase').toBe(true);
    vi.advanceTimersByTime(300); // next retry captures Yes
    expect(sendSpecialKeys.mock.calls).toEqual([['Down'], ['Enter']]);
    expect(trustHandledValue).toBe(true);
  });

  it('does not latch trustHandled when the initial Enter delivery fails and retries on the next frame', () => {
    let enterAttempts = 0;
    const sendSpecialKeys = vi.fn((key: string) => {
      if (key === 'Enter') {
        enterAttempts += 1;
        return enterAttempts >= 2; // first delivery reports failure, second succeeds
      }
      return true;
    });
    installClaude({ sendSpecialKeys }, { workingDir: '/workspace/repo' });
    authoritativeScreen = CLAUDE_ORDINARY_YES;
    const handler = extractTrustHandler();
    handler('Yes, I trust this folder');
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys).toHaveBeenCalledWith('Enter');
    expect(trustHandledValue, 'a failed delivery must not latch trustHandled').toBe(false);
    // The dialog is still up; a later trust frame must be allowed to retry.
    handler('Yes, I trust this folder');
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys.mock.calls.filter(c => c[0] === 'Enter')).toHaveLength(2);
    expect(trustHandledValue).toBe(true);
  });

  it('does not latch when the post-Down Enter delivery fails and retries on a later Yes frame', () => {
    let enterAttempts = 0;
    const sendSpecialKeys = vi.fn((key: string) => {
      if (key === 'Down') authoritativeScreen = CLAUDE_HOME_YES;
      if (key === 'Enter') {
        enterAttempts += 1;
        return enterAttempts >= 2;
      }
      return true;
    });
    installClaude({ sendSpecialKeys });
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    handler(CLAUDE_HOME_NO);
    vi.advanceTimersByTime(550);
    expect(sendSpecialKeys.mock.calls[0]).toEqual(['Down']);
    expect(trustHandledValue, 'a failed post-Down Enter must not latch').toBe(false);
    // A later Yes frame retries delivery.
    handler(CLAUDE_HOME_YES);
    vi.advanceTimersByTime(400);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down'], ['Enter'], ['Enter']]);
    expect(trustHandledValue).toBe(true);
  });

  it('propagates a false write() result so the fallback backend can retry', () => {
    const write = vi.fn(() => false);
    installClaude({ write }, { workingDir: '/workspace/repo' });
    authoritativeScreen = CLAUDE_ORDINARY_YES;
    const handler = extractTrustHandler();
    handler('Yes, I trust this folder');
    vi.advanceTimersByTime(400);
    expect(write).toHaveBeenCalledWith('\r');
    expect(trustHandledValue).toBe(false);
  });

  it.each([
    [{ adoptMode: true }],
    [{ existingAppServerEndpoint: 'http://app-server' }],
    [{ sharedServer: { transport: 'agy-connect' } }],
  ])('leaves externally owned sessions alone: %j', config => {
    const sendSpecialKeys = vi.fn();
    installClaude({ sendSpecialKeys }, config);
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    expect(handler(CLAUDE_HOME_NO)).toBe(false);
    vi.runAllTimers();
    expect(sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('leaves a workflow trust decision to its owner', () => {
    const sendSpecialKeys = vi.fn();
    installClaude({ sendSpecialKeys }, {}, true);
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    expect(handler(CLAUDE_HOME_NO)).toBe(false);
    vi.runAllTimers();
    expect(sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('does not send the post-Down Enter after a generation change', () => {
    const sendSpecialKeys = vi.fn();
    installClaude({ sendSpecialKeys });
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    handler(CLAUDE_HOME_NO);
    vi.advanceTimersByTime(400);
    authoritativeScreen = CLAUDE_HOME_YES;
    (globalThis as Record<string, unknown>).cliSpawnGeneration = 1;
    vi.advanceTimersByTime(150);
    expect(sendSpecialKeys.mock.calls).toEqual([['Down']]);
  });

  it('does not send the post-Down Enter into a replacement backend', () => {
    const first = vi.fn();
    const second = vi.fn();
    installClaude({ sendSpecialKeys: first });
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    handler(CLAUDE_HOME_NO);
    vi.advanceTimersByTime(400);
    authoritativeScreen = CLAUDE_HOME_YES;
    (globalThis as Record<string, unknown>).backend = { sendSpecialKeys: second };
    vi.advanceTimersByTime(150);
    expect(first.mock.calls).toEqual([['Down']]);
    expect(second).not.toHaveBeenCalled();
  });

  it('swallows repeated frames across both phases and sends exactly Down then Enter', () => {
    const sendSpecialKeys = vi.fn((key: string) => {
      if (key === 'Down') authoritativeScreen = CLAUDE_HOME_YES;
    });
    installClaude({ sendSpecialKeys });
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    expect(handler(CLAUDE_HOME_NO)).toBe(true);
    expect(handler(CLAUDE_HOME_NO)).toBe(false);
    vi.advanceTimersByTime(400);
    expect(handler(CLAUDE_HOME_YES)).toBe(false);
    vi.advanceTimersByTime(150);
    handler(CLAUDE_HOME_YES);
    vi.runAllTimers();
    expect(sendSpecialKeys.mock.calls).toEqual([['Down'], ['Enter']]);
  });

  it('refuses to send Down from non-authoritative or remote screen evidence', () => {
    for (const config of [{ backendType: 'remote-runner' }, {}]) {
      const sendSpecialKeys = vi.fn();
      installClaude({ sendSpecialKeys }, config);
      mutationAuthoritative = 'backendType' in config;
      authoritativeScreen = CLAUDE_HOME_NO;
      const handler = extractTrustHandler();
      handler(CLAUDE_HOME_NO);
      vi.advanceTimersByTime(400);
      expect(sendSpecialKeys).not.toHaveBeenCalled();
      expect(claudePendingValue).toBe(false);
      vi.clearAllTimers();
    }
  });

  it('keeps a stale timer from clearing a newer generation pending latch', () => {
    const oldSend = vi.fn();
    const newSend = vi.fn((key: string) => {
      if (key === 'Down') authoritativeScreen = CLAUDE_HOME_YES;
    });
    installClaude({ sendSpecialKeys: oldSend });
    authoritativeScreen = CLAUDE_HOME_NO;
    const handler = extractTrustHandler();
    handler(CLAUDE_HOME_NO);
    vi.advanceTimersByTime(40);
    claudePendingValue = false; // teardown for the replaced generation
    (globalThis as Record<string, unknown>).cliSpawnGeneration = 1;
    (globalThis as Record<string, unknown>).backend = { sendSpecialKeys: newSend };
    handler(CLAUDE_HOME_NO);
    vi.advanceTimersByTime(360); // old timer fires at t=400
    expect(claudePendingValue).toBe(true);
    expect(handler(CLAUDE_HOME_NO)).toBe(false);
    vi.advanceTimersByTime(550);
    expect(oldSend).not.toHaveBeenCalled();
    expect(newSend.mock.calls).toEqual([['Down'], ['Enter']]);
  });
});
