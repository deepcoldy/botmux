import { describe, expect, it, vi } from 'vitest';
import {
  parseAntigravityFooterBackgroundTasks,
  parseAntigravityFooterCounts,
  parseAntigravityFooterEvidence,
  parseAntigravityFooterSubagents,
} from '../src/adapters/cli/antigravity.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const IDLE_NO_TASKS = [
  '────────────────────────────────────────────────────────────────────────',
  '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
  '────────────────────────────────────────────────────────────────────────',
  '? for shortcuts                                          auto · Gemini 4 Neon · high',
  '',
].join('\n');

const IDLE_ONE_TASK = [
  '────────────────────────────────────────────────────────────────────────',
  '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
  '────────────────────────────────────────────────────────────────────────',
  '● [19:44:14] 9m 45s timer running',
  '────────────────────────────────────────────────────────────────────────',
  '? for shortcuts   auto · Gemini 4 Neon · high · 1 task(s) · /tasks',
  '',
].join('\n');

const WORKING_TWO_TASKS = [
  '● Bash(sleep 30)',
  '⣻ Running command...',
  '────────',
  '>',
  '────────',
  '● command running',
  '────────',
  'esc to cancel · 2 task(s)',
].join('\n');

const IDLE_ONE_SUBAGENT = [
  '────────────────────────────────────────────────────────────────────────',
  '>',
  '────────────────────────────────────────────────────────────────────────',
  '● Agent(research: Reviewer) · Gemini 4 Neon  Checking scope ... · 3m12s',
  '────────────────────────────────────────────────────────────────────────',
  '? for shortcuts   auto · Gemini 4 Neon · xhigh · 1 subagent(s)',
  '',
].join('\n');

const IDLE_TASK_AND_SUBAGENTS = [
  '────────',
  '>',
  '────────',
  '● command running',
  '● Agent(research: Reviewer) · 12s',
  '────────',
  '? for shortcuts   auto · Gemini 4 Neon · xhigh · 1 task(s) · 2 subagent(s)',
].join('\n');

describe('parseAntigravityFooterBackgroundTasks', () => {
  it('parses running background task and subagent counts from real ready and busy footers', () => {
    expect(parseAntigravityFooterBackgroundTasks(IDLE_ONE_TASK)).toBe(1);
    expect(parseAntigravityFooterSubagents(IDLE_ONE_TASK)).toBe(0);
    expect(parseAntigravityFooterBackgroundTasks(WORKING_TWO_TASKS)).toBe(2);
    expect(parseAntigravityFooterSubagents(WORKING_TWO_TASKS)).toBe(0);
    expect(parseAntigravityFooterBackgroundTasks(IDLE_ONE_SUBAGENT)).toBe(1);
    expect(parseAntigravityFooterSubagents(IDLE_ONE_SUBAGENT)).toBe(1);
    expect(parseAntigravityFooterBackgroundTasks(IDLE_TASK_AND_SUBAGENTS)).toBe(3);
    expect(parseAntigravityFooterSubagents(IDLE_TASK_AND_SUBAGENTS)).toBe(2);
    // ANSI + CRLF tmux capture
    const colored = IDLE_ONE_SUBAGENT.split('\n').map(l => `\x1b[38;2;99;102;241m${l}\x1b[0m`).join('\r\n');
    expect(parseAntigravityFooterBackgroundTasks(colored)).toBe(1);
    expect(parseAntigravityFooterSubagents(colored)).toBe(1);
  });

  it('handles narrow wrapped two-line footers for both tasks and subagents', () => {
    const wrapped = [
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · high ·',
      '3 task(s) · /tasks',
    ].join('\n');
    expect(parseAntigravityFooterBackgroundTasks(wrapped)).toBe(3);
    expect(parseAntigravityFooterSubagents(wrapped)).toBe(0);

    const wrappedSubagent = [
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh ·',
      '1 task(s) · 2 subagent(s)',
    ].join('\n');
    expect(parseAntigravityFooterBackgroundTasks(wrappedSubagent)).toBe(3);
    expect(parseAntigravityFooterSubagents(wrappedSubagent)).toBe(2);

    const wrappedBullet = [
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh',
      '· 2 subagent(s)',
    ].join('\n');
    expect(parseAntigravityFooterSubagents(wrappedBullet)).toBe(2);

    const wrappedWordSplit = [
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · 2',
      'subagent(s)',
    ].join('\n');
    expect(parseAntigravityFooterSubagents(wrappedWordSplit)).toBe(2);

    const wrappedTaskWordSplit = [
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · 3',
      'task(s) · /tasks',
    ].join('\n');
    expect(parseAntigravityFooterCounts(wrappedTaskWordSplit)).toEqual({ tasks: 3, subagents: 0 });
  });

  it('fully consumes bounded native footer continuations before extracting counts', () => {
    const threeRows = [
      '────────',
      '? for shortcuts ·',
      'Gemini 4 Neon · xhigh ·',
      '2 subagent(s)',
    ].join('\n');
    expect(parseAntigravityFooterCounts(threeRows)).toEqual({ tasks: 0, subagents: 2 });

    const modelAndCountOnSameContinuation = [
      '────────',
      '? for shortcuts ·',
      'Gemini 4 Neon · xhigh · 2 subagent(s)',
    ].join('\n');
    expect(parseAntigravityFooterEvidence(modelAndCountOnSameContinuation)).toEqual({
      counts: { tasks: 0, subagents: 2 },
      visibleCounts: { tasks: 0, subagents: 2 },
    });
  });

  it('skips custom statusLine rows below the native footer without false-negative or false-positive counts', () => {
    // Custom statusLine starting with `●` (e.g. git status bar) under `stack_with_default: true`.
    const withBulletStatusLine = [
      '────────',
      '>',
      '────────',
      '● Agent(research: Reviewer) · 12s',
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh · 1 subagent(s)',
      '● main · ctx 42%',
    ].join('\n');
    expect(parseAntigravityFooterCounts(withBulletStatusLine)).toEqual({ tasks: 0, subagents: 1 });

    // Custom statusLine containing misleading `subagent(s)` text must not poison an idle native footer.
    const withMisleadingStatusLine = [
      '────────',
      '>',
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh',
      'STATUSLINE_PROBE_ROW · 3 subagent(s) · 2 task(s)',
    ].join('\n');
    expect(parseAntigravityFooterCounts(withMisleadingStatusLine)).toEqual({ tasks: 0, subagents: 0 });

    // Narrow 2-line wrapped native footer PLUS a custom statusLine row below it.
    const wrappedWithStatusLine = [
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh ·',
      '2 subagent(s)',
      '● main · ctx 42%',
    ].join('\n');
    expect(parseAntigravityFooterCounts(wrappedWithStatusLine)).toEqual({ tasks: 0, subagents: 2 });
  });

  it('returns undefined instead of counting a footer with an unconsumed or unclassifiable tail', () => {
    const stackedCustomRows = [
      '────────',
      '? for shortcuts ·',
      'release · 3 subagent(s)',
      'ctx 42%',
    ].join('\n');
    expect(parseAntigravityFooterCounts(stackedCustomRows)).toBeUndefined();
    expect(parseAntigravityFooterCounts(stackedCustomRows.replace('ctx 42%', '● main · ctx 42%'))).toBeUndefined();
    expect(parseAntigravityFooterEvidence(stackedCustomRows).visibleCounts).toEqual({ tasks: 0, subagents: 0 });

    for (const customRows of [
      ['release · 3 subagent(s)'],
      ['Gemini 4 Neon · xhigh ·', 'release · 3 subagent(s)'],
      ['Gemini 4 Neon · xhigh ·', 'release · 3 subagent(s)', '4 task(s)'],
    ]) {
      const ambiguousCustomCounts = ['────────', '? for shortcuts ·', ...customRows].join('\n');
      expect(parseAntigravityFooterCounts(ambiguousCustomCounts)).toBeUndefined();
      expect(parseAntigravityFooterEvidence(ambiguousCustomCounts).visibleCounts).toEqual({ tasks: 0, subagents: 0 });
    }

    const footerAbovePermissionOverlay = [
      '────────',
      '? for shortcuts · 1 subagent(s)',
      'Allow this command?',
      '1. Yes',
      '2. No',
    ].join('\n');
    expect(parseAntigravityFooterCounts(footerAbovePermissionOverlay)).toBeUndefined();
    expect(parseAntigravityFooterEvidence(footerAbovePermissionOverlay)).toEqual({
      counts: undefined,
      visibleCounts: { tasks: 0, subagents: 1 },
    });

    const wrappedActiveFooterWithPlainStatus = [
      '────────',
      '? for shortcuts ·',
      '2 subagent(s)',
      'STATUSLINE_PROBE_ROW · ctx 42%',
    ].join('\n');
    expect(parseAntigravityFooterEvidence(wrappedActiveFooterWithPlainStatus)).toEqual({
      counts: undefined,
      visibleCounts: { tasks: 0, subagents: 2 },
    });
  });

  it('returns 0 when the real footer is visible without task(s) or subagent(s)', () => {
    expect(parseAntigravityFooterBackgroundTasks(IDLE_NO_TASKS)).toBe(0);
    expect(parseAntigravityFooterSubagents(IDLE_NO_TASKS)).toBe(0);
    expect(parseAntigravityFooterBackgroundTasks('output\n────────\nesc to cancel\n')).toBe(0);
    expect(parseAntigravityFooterSubagents('output\n────────\nesc to cancel\n')).toBe(0);
  });

  it('recognizes bottom prompt dividers with embedded ctx usage indicators and clears background counts', () => {
    const idleWithCtxPct = [
      '────────────────────────────────────────────────────────────',
      '>',
      '───────────────────────────────────────────────── ctx 27% ──',
      '? for shortcuts                         auto · Gemini Neon · high',
    ].join('\n');
    expect(parseAntigravityFooterCounts(idleWithCtxPct)).toEqual({ tasks: 0, subagents: 0 });
    expect(parseAntigravityFooterBackgroundTasks(idleWithCtxPct)).toBe(0);

    const idleWithCtxRatio = idleWithCtxPct.replace('ctx 27%', 'ctx 420k/1M');
    expect(parseAntigravityFooterCounts(idleWithCtxRatio)).toEqual({ tasks: 0, subagents: 0 });

    const ansiColoredCtx = [
      '\x1b[38;5;64m────────────────────────────────────────────────────────────',
      '\x1b[94m>\x1b[39m',
      '\x1b[38;5;64m───────────────────────────────────────────────\x1b[2m\x1b[39m ctx \x1b[0m\x1b[34m27%\x1b[2m\x1b[39m \x1b[0m\x1b[38;5;98m──',
      '\x1b[90m? for shortcuts\x1b[39m                         \x1b[2mauto · Gemini Neon · high',
    ].join('\r\n');
    expect(parseAntigravityFooterCounts(ansiColoredCtx)).toEqual({ tasks: 0, subagents: 0 });

    // Stripped rawSnapshot collapses box-drawing bars into spaces, leaving `ctx 27%` above the footer.
    const rawSnapshotWithCtx = [
      '',
      '>',
      'ctx 27%',
      '? for shortcuts                         auto · Gemini Neon · high',
    ].join('\n');
    expect(parseAntigravityFooterCounts(rawSnapshotWithCtx)).toEqual({ tasks: 0, subagents: 0 });

    // Bare `ctx 27%` after prose (no empty composer above) must not spoof a footer boundary.
    expect(parseAntigravityFooterCounts('prose\nctx 27%\n? for shortcuts · 2 task(s)')).toBeUndefined();
  });

  it('ignores quoted footer text in scrollback/body and reads only the viewport tail footer', () => {
    const bodyQuotingTasks = [
      'Here is an old footer quote:',
      '? for shortcuts   auto · 5 task(s) · 2 subagent(s) · /tasks',
      IDLE_NO_TASKS,
    ].join('\n');
    expect(parseAntigravityFooterBackgroundTasks(bodyQuotingTasks)).toBe(0);
    expect(parseAntigravityFooterSubagents(bodyQuotingTasks)).toBe(0);

    // Body line without a separator boundary must not be treated as a real footer.
    expect(parseAntigravityFooterBackgroundTasks('prose line\n? for shortcuts · 4 task(s)')).toBeUndefined();
    // Blank lines after prose, bullet output without composer, or permission dialogs must not be treated as a footer boundary either.
    expect(parseAntigravityFooterBackgroundTasks('prose\n\n? for shortcuts · 4 task(s)')).toBeUndefined();
    expect(parseAntigravityFooterBackgroundTasks('● Bash(git status)\n\n? for shortcuts · 1 subagent(s)')).toBeUndefined();
    expect(parseAntigravityFooterSubagents('● Bash(git status)\n\n? for shortcuts · 1 subagent(s)')).toBeUndefined();
    expect(parseAntigravityFooterBackgroundTasks('Allow this command?\n\n? for shortcuts · 2 task(s)')).toBeUndefined();
    expect(parseAntigravityFooterBackgroundTasks('? for shortcuts · 2 task(s)')).toBeUndefined();
    // PTY rawSnapshot strips box-drawing bars into blanks, but keeps the native empty composer row above.
    const rawSnapshotIdle = [
      '',
      '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
      '',
      '? for shortcuts   auto · Gemini 4 Neon · high · 2 task(s) · /tasks',
    ].join('\n');
    expect(parseAntigravityFooterBackgroundTasks(rawSnapshotIdle)).toBe(2);
    // PTY/tmux rawSnapshot with a stripped separator also places `● Agent(...)` / `● timer` between composer and footer.
    const rawSnapshotWithSubagentStrip = [
      '',
      '>',
      '',
      '● Agent(research: Reviewer) · Gemini 4 Neon  Checking scope ... · 3m12s',
      '',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh · 1 subagent(s)',
    ].join('\n');
    expect(parseAntigravityFooterBackgroundTasks(rawSnapshotWithSubagentStrip)).toBe(1);
    expect(parseAntigravityFooterSubagents(rawSnapshotWithSubagentStrip)).toBe(1);

    const rawSnapshotWithTaskStrip = [
      '',
      '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
      '',
      '● [19:44:14] 9m 45s timer running',
      '',
      '? for shortcuts   auto · Gemini 4 Neon · high · 1 task(s) · /tasks',
    ].join('\n');
    expect(parseAntigravityFooterBackgroundTasks(rawSnapshotWithTaskStrip)).toBe(1);
    expect(parseAntigravityFooterSubagents(rawSnapshotWithTaskStrip)).toBe(0);
  });

  it('returns undefined when no real footer is present (capture failure, overlay, error composer)', () => {
    expect(parseAntigravityFooterBackgroundTasks('')).toBeUndefined();
    expect(parseAntigravityFooterSubagents('')).toBeUndefined();
    expect(parseAntigravityFooterBackgroundTasks('Allow this command?\n1. Yes\n2. No')).toBeUndefined();
    expect(parseAntigravityFooterBackgroundTasks('⚠ Request failed.\nError ID: abc\n────\n>\n────')).toBeUndefined();
  });
});

describe('worker Antigravity footer background wait integration', () => {
  function harness(authoritative = true) {
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'antigravity' },
      antigravityFooterBackgroundTasks: 0,
      antigravityFooterSubagents: 0,
      antigravityHeldForFooterSubagents: false,
      busyPatternIdleProbeTimer: null,
      backgroundWaitTasks: 0,
      backgroundStopScanSinceMs: 0,
      backgroundStopScanOffsets: new Map<string, number>(),
      backgroundTaskTracker: { backgroundWait: () => 0 },
      backendScreenEvidenceIsAuthoritativeForMutation: () => authoritative,
      parseAntigravityFooterBackgroundTasks,
      parseAntigravityFooterCounts,
      parseAntigravityFooterSubagents,
      isPromptReady: false,
      isFlushing: false,
      backend: {},
      activeTurnAuthority: { snapshot: () => ({ started: true }) },
      codexBridgeFallbackActive: () => false,
      cliName: () => 'Antigravity',
      scheduleBusyPatternIdleProbe: vi.fn(),
      syncBackgroundTaskPinsToDaemon: vi.fn(),
      screenUpdateTimer: null,
      renderer: null,
      lastAnalyzerSnapshot: 'stale',
      nativeSessionForkPending: () => false,
      inputDeliveryObservedCliSessionId: 'conv-1',
      publishCliSessionIdToDaemon: () => true,
      sessionId: 'sid',
      currentBotmuxTurnId: 'om_1',
      currentBotmuxDispatchAttempt: undefined,
      send: vi.fn(),
      log: vi.fn(),
      ensureAntigravityCotReader: vi.fn(),
    };
    scope.observeAntigravityFooterBackgroundTasks = loadWorkerFunction('observeAntigravityFooterBackgroundTasks', scope);
    scope.refreshBackgroundWait = loadWorkerFunction('refreshBackgroundWait', scope);
    scope.backgroundWaitPayload = loadWorkerFunction('backgroundWaitPayload', scope);
    scope.stopScreenUpdates = loadWorkerFunction('stopScreenUpdates', scope);
    scope.persistCliSessionId = loadWorkerFunction('persistCliSessionId', scope);
    return scope;
  }

  it('publishes count from footer, preserves it across unreadable frames, and clears on completion', () => {
    const h = harness();
    h.observeAntigravityFooterBackgroundTasks(IDLE_ONE_TASK);
    h.refreshBackgroundWait();
    expect(h.backgroundWaitPayload()).toEqual({ backgroundTasks: 1 });

    // Unreadable/overlay screen returns undefined → must NOT overwrite with 0.
    h.observeAntigravityFooterBackgroundTasks('Allow this command?\n1. Yes');
    h.refreshBackgroundWait();
    expect(h.backgroundWaitPayload()).toEqual({ backgroundTasks: 1 });

    // Task finishes/cancels → real footer without task(s) clears count to 0.
    h.observeAntigravityFooterBackgroundTasks(IDLE_NO_TASKS);
    h.refreshBackgroundWait();
    expect(h.backgroundWaitPayload()).toEqual({});
  });

  it('clears latched background task count after status strip disappears back to a ctx-indicator divider', () => {
    const h = harness();
    const runningWithCtxAndStrip = [
      '────────────────────────────────────────────────────────────',
      '>',
      '───────────────────────────────────────────────── ctx 27% ──',
      '● Bash(sleep 10) · 8s',
      '────────────────────────────────────────────────────────────',
      'esc to cancel · 1 task(s) · /tasks      auto · Gemini Neon',
    ].join('\n');
    const idleWithCtxOnly = [
      '────────────────────────────────────────────────────────────',
      '>',
      '───────────────────────────────────────────────── ctx 27% ──',
      '? for shortcuts                         auto · Gemini Neon',
    ].join('\n');

    h.observeAntigravityFooterBackgroundTasks(runningWithCtxAndStrip);
    h.refreshBackgroundWait();
    expect(h.backgroundWaitPayload()).toEqual({ backgroundTasks: 1 });

    h.observeAntigravityFooterBackgroundTasks(idleWithCtxOnly);
    h.refreshBackgroundWait();
    expect(h.backgroundWaitPayload()).toEqual({});
  });

  it('ignores non-authoritative screens', () => {
    const h = harness(false);
    h.observeAntigravityFooterBackgroundTasks(IDLE_ONE_TASK);
    h.refreshBackgroundWait();
    expect(h.backgroundWaitPayload()).toEqual({});
  });

  it('resets footer background count on stopScreenUpdates and conversation switch', () => {
    const h = harness();
    h.observeAntigravityFooterBackgroundTasks(IDLE_ONE_TASK);
    h.refreshBackgroundWait();
    expect(h.backgroundWaitPayload()).toEqual({ backgroundTasks: 1 });

    h.persistCliSessionId('conv-2');
    expect(h.backgroundWaitPayload()).toEqual({});

    h.observeAntigravityFooterBackgroundTasks(WORKING_TWO_TASKS);
    h.refreshBackgroundWait();
    expect(h.backgroundWaitPayload()).toEqual({ backgroundTasks: 2 });

    h.stopScreenUpdates();
    h.refreshBackgroundWait();
    expect(h.backgroundWaitPayload()).toEqual({});
  });

  it('triggers idle probe when active subagents drop to 0 while the turn is held non-ready', () => {
    const h = harness();
    h.observeAntigravityFooterBackgroundTasks(IDLE_ONE_SUBAGENT);
    h.refreshBackgroundWait();
    expect(h.backgroundWaitPayload()).toEqual({ backgroundTasks: 1 });
    expect(h.scheduleBusyPatternIdleProbe).not.toHaveBeenCalled();

    // Unreadable frame keeps count and must not fire premature idle probe.
    h.observeAntigravityFooterBackgroundTasks('Allow this command?\n1. Yes');
    expect(h.scheduleBusyPatternIdleProbe).not.toHaveBeenCalled();

    // Subagent finishes silently → footer clears `1 subagent(s)` → triggers idle probe.
    h.observeAntigravityFooterBackgroundTasks(IDLE_NO_TASKS);
    h.refreshBackgroundWait();
    expect(h.backgroundWaitPayload()).toEqual({});
    expect(h.scheduleBusyPatternIdleProbe).toHaveBeenCalledTimes(1);
    expect(h.scheduleBusyPatternIdleProbe).toHaveBeenCalledWith('Antigravity subagent-idle');
  });

  it('does not trigger subagent idle probe when only task(s) clear or prompt is already ready', () => {
    const h = harness();
    h.observeAntigravityFooterBackgroundTasks(IDLE_ONE_TASK);
    h.observeAntigravityFooterBackgroundTasks(IDLE_NO_TASKS);
    expect(h.scheduleBusyPatternIdleProbe).not.toHaveBeenCalled();

    h.isPromptReady = true;
    h.observeAntigravityFooterBackgroundTasks(IDLE_ONE_SUBAGENT);
    h.observeAntigravityFooterBackgroundTasks(IDLE_NO_TASKS);
    expect(h.scheduleBusyPatternIdleProbe).not.toHaveBeenCalled();
  });

  it('retries subagent-idle probe on a later tick if the 1→0 edge landed while isFlushing was true (level-triggered hold)', () => {
    const h = harness();
    h.antigravityHeldForFooterSubagents = true;
    h.antigravityFooterSubagents = 1;
    h.isFlushing = true;
    // Edge arrives during flush: count drops to 0, probe deferred while flushing.
    h.observeAntigravityFooterBackgroundTasks(IDLE_NO_TASKS);
    expect(h.antigravityFooterSubagents).toBe(0);
    expect(h.scheduleBusyPatternIdleProbe).not.toHaveBeenCalled();

    // Flush completes without starting a new turn; next 2s tick still sees held=true && subagents=0 → triggers probe!
    h.isFlushing = false;
    h.observeAntigravityFooterBackgroundTasks(IDLE_NO_TASKS);
    expect(h.scheduleBusyPatternIdleProbe).toHaveBeenCalledTimes(1);
    expect(h.scheduleBusyPatternIdleProbe).toHaveBeenCalledWith('Antigravity subagent-idle');
  });
});
