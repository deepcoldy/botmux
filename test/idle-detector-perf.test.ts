import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliAdapter } from '../src/adapters/cli/types.js';
import { IdleDetector, stripAnsiScreenText } from '../src/utils/idle-detector.js';

/** Reference 6-pass implementation matching pre-optimization stripAnsiScreenText semantics. */
function referenceStripAnsi(str: string): string {
  return str
    .replace(/\x1b\[(\d*)C/g, (_m, n) => ' '.repeat(Number(n) || 1))
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '')
    .replace(/\x1b[()][0-9A-B]/g, '')
    .replace(/\x1b[ -/]*[@-~]/g, '')
    .replace(/[\x0e\x0f]/g, '');
}

function makeCli(overrides: Partial<CliAdapter> = {}): CliAdapter {
  return {
    id: 'test-perf-cli',
    resolvedBin: '/usr/bin/test-perf-cli',
    buildArgs: () => [],
    writeInput: async () => {},
    systemHints: [],
    altScreen: false,
    ...overrides,
  };
}

// ─── stripAnsiScreenText: plain-text fast path & full equivalence ─────────

describe('stripAnsiScreenText: fast path & ANSI/control equivalence', () => {
  it.each([
    ['empty string', ''],
    ['plain ASCII line', 'Compiling src/utils/idle-detector.ts (42/100)... ok\n'],
    ['plain CJK and emoji', '正在构建产物 ✓ 完成 100% — 无转义字符\r\n'],
    ['non-stripped control chars (BEL/BS/TAB/NUL/C1)', 'a\x07b\x08c\td\x00e\u009b31mf'],
    ['bare SO and SI shift bytes without ESC', 'head\x0emiddle\x0ftail\x0e\x0f'],
    ['cursor-forward default/zero/multi', 'A\x1b[CB\x1b[0CC\x1b[5CD'],
    ['CSI SGR with colon subparams and private modes', '\x1b[?25l\x1b[4:3m\x1b[38;2;255;0;0mERR\x1b[0m\x1b[?25h'],
    ['CSI cursor addressing and erase line with intermediate', '\x1b[12;34H\x1b[2K\x1b[1 q❯ prompt'],
    ['OSC terminated by BEL', '\x1b]0;Window Title\x07❯ ready'],
    ['OSC 8 hyperlink terminated by ST (ESC \\)', '\x1b]8;;https://example.com\x1b\\click\x1b]8;;\x1b\\'],
    ['OSC unterminated at EOF', 'before\x1b]0;unterminated-title'],
    ['charset designation ESC(B / ESC)0 / ESC(A', '\x1b(Bhello\x1b)0world\x1b(A!'],
    ['two-byte escape sequences', '\x1bM\x1b7\x1bc\x1b=line'],
    [
      'mixed full terminal frame',
      '\x1b[2K\x1b[32m❯\x1b[0m\x1b[2C\x1b]8;;https://g.co\x1b\\Ask\x1b]8;;\x1b\\\x1b(B\x0e\x0f\x1b[4:3m ok\x1b[0m',
    ],
  ])('matches reference semantics verbatim: %s', (_label, input) => {
    expect(stripAnsiScreenText(input)).toBe(referenceStripAnsi(input));
  });

  it('returns plain strings unchanged without mutating non-ANSI content', () => {
    const plain = 'line 1\r\nline 2\tcol\n❯ Ask anything (100% left)';
    expect(stripAnsiScreenText(plain)).toBe(plain);
  });

  it('strips bare SO/SI bytes even when no ESC byte is present', () => {
    expect(stripAnsiScreenText('\x0e❯ prompt\x0f')).toBe('❯ prompt');
    expect(stripAnsiScreenText('\x0e\x0f')).toBe('');
  });
});

// ─── Global regex caching: lastIndex isolation & flags preservation ───────

describe('IdleDetector: cached global regex reuse & lastIndex isolation', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('does not observe or mutate caller lastIndex on global staticBusy / clear patterns', () => {
    const staticBusyPattern = /QUEUED/g;
    const staticBusyClearPattern = /PROMPT>/g;
    staticBusyPattern.lastIndex = 9;
    staticBusyClearPattern.lastIndex = 11;

    const detector = new IdleDetector(makeCli({
      readyPattern: /PROMPT>/,
      staticBusyPattern,
      staticBusyClearPattern,
    }));
    const onIdle = vi.fn();
    detector.onIdle(onIdle);

    // Match starts at index 0 (< caller lastIndex 9), proving cached clone starts at 0.
    detector.feed('QUEUED\nPROMPT> queued still\nQUEUED');
    expect(staticBusyPattern.lastIndex).toBe(9);
    expect(staticBusyClearPattern.lastIndex).toBe(11);

    vi.advanceTimersByTime(10_000);
    expect(onIdle).not.toHaveBeenCalled();

    // Clear at index 0 (< caller lastIndex 11) must still clear the latch.
    detector.feed('PROMPT>');
    expect(staticBusyPattern.lastIndex).toBe(9);
    expect(staticBusyClearPattern.lastIndex).toBe(11);

    vi.advanceTimersByTime(2_500);
    expect(onIdle).toHaveBeenCalledTimes(1);

    // Second cycle reuses cached regexes with reset lastIndex.
    detector.feed('QUEUED again');
    expect(staticBusyPattern.lastIndex).toBe(9);
    vi.advanceTimersByTime(10_000);
    expect(onIdle).toHaveBeenCalledTimes(1);

    detector.dispose();
  });

  it('does not mutate caller lastIndex on global startup patterns across chunk and screen scans', () => {
    const startupPendingPattern = /model:\s+loading/gi;
    const startupReadyPattern = /model:\s+ready/gi;
    startupPendingPattern.lastIndex = 15;
    startupReadyPattern.lastIndex = 20;

    const detector = new IdleDetector(makeCli({
      startupPendingPattern,
      startupReadyPattern,
    }));

    // Screen scan: loading below ready -> stays pending, caller lastIndex untouched.
    expect(detector.observeStartupScreen('MODEL: READY\nMODEL: LOADING')).toBe(false);
    expect(detector.isStartupPending()).toBe(true);
    expect(startupPendingPattern.lastIndex).toBe(15);
    expect(startupReadyPattern.lastIndex).toBe(20);

    // Chunk scan: ready banner at index 0 (< lastIndex 20) completes startup.
    detector.feed('Model: Ready');
    expect(detector.isStartupComplete()).toBe(true);
    expect(detector.isStartupPending()).toBe(false);
    expect(startupPendingPattern.lastIndex).toBe(15);
    expect(startupReadyPattern.lastIndex).toBe(20);

    detector.dispose();
  });

  it('preserves regex flags (i, m, s, u) and handles zero-width matches without hanging', () => {
    const detector = new IdleDetector(makeCli({
      readyPattern: /→/,
      staticBusyPattern: /^queued.busy$/ims,
      staticBusyClearPattern: /(?=\p{Symbol})/u,
    }));
    const onIdle = vi.fn();
    detector.onIdle(onIdle);

    // Matches multiline + dotAll + case-insensitive.
    detector.feed('header\nQUEUED\nBUSY\nfooter');
    vi.advanceTimersByTime(10_000);
    expect(onIdle).not.toHaveBeenCalled();

    // Zero-width lookahead with unicode property flag matches '→' (Sm) without infinite loop.
    detector.feed('→');
    vi.advanceTimersByTime(2_500);
    expect(onIdle).toHaveBeenCalledTimes(1);

    detector.dispose();
  });

  it('preserves sticky (y) flag semantics without mutating caller lastIndex', () => {
    const startupPendingPattern = /LOADING/y;
    const startupReadyPattern = /READY/y;
    startupPendingPattern.lastIndex = 5;
    startupReadyPattern.lastIndex = 5;

    const detector = new IdleDetector(makeCli({
      startupPendingPattern,
      startupReadyPattern,
    }));

    // Sticky regex anchored at 0 does not match when prefixed by spaces.
    detector.feed('  LOADING');
    expect(detector.isStartupPending()).toBe(false);
    expect(startupPendingPattern.lastIndex).toBe(5);

    // Fresh detector with text starting at index 0 matches sticky pattern.
    const detector2 = new IdleDetector(makeCli({
      startupPendingPattern,
      startupReadyPattern,
    }));
    detector2.feed('LOADING...');
    expect(detector2.isStartupPending()).toBe(true);
    expect(startupPendingPattern.lastIndex).toBe(5);

    detector.dispose();
    detector2.dispose();
  });
});

// ─── observeStartupChunk: split escapes, incremental tail & authority ─────

describe('IdleDetector: observeStartupChunk optimization & equivalence', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('still detects startup pending when an ANSI CSI escape is split across chunks', () => {
    const detector = new IdleDetector(makeCli({
      startupPendingPattern: /model:\s+loading/,
      startupReadyPattern: /model:\s+claude/,
    }));

    // Split CSI right before "loading": naive per-chunk stripping would leave "\x1b[3" + "2m" intact.
    detector.feed('banner\nmodel: \x1b[3');
    expect(detector.isStartupPending()).toBe(false);
    detector.feed('2mloading\x1b[0m');
    expect(detector.isStartupPending()).toBe(true);

    // Split CSI before "claude" still completes startup.
    detector.feed('\nmodel: \x1b[38;5;');
    expect(detector.isStartupComplete()).toBe(false);
    detector.feed('2mclaude\x1b[0m');
    expect(detector.isStartupComplete()).toBe(true);
    expect(detector.isStartupPending()).toBe(false);

    detector.dispose();
  });

  it('still detects startup pending when an OSC sequence is split across chunks', () => {
    const detector = new IdleDetector(makeCli({
      startupPendingPattern: /model:\s+loading/,
      startupReadyPattern: /model:\s+ready/,
    }));

    detector.feed('model: \x1b]0;init-title');
    expect(detector.isStartupPending()).toBe(false);
    detector.feed('-part2\x07loading');
    expect(detector.isStartupPending()).toBe(true);

    detector.dispose();
  });

  it('handles plain-text and SO/SI-only incremental startup chunks beyond the 8 KiB rolling window', () => {
    const detector = new IdleDetector(makeCli({
      startupPendingPattern: /model:\s+loading/,
      startupReadyPattern: /model:\s+ready/,
      startupResume: {
        historyPattern: /Resuming session/,
        isReady: () => true,
      },
    }));

    // Plain-text chunks with bare SO/SI shift bytes (no ESC -> incremental fast path).
    detector.feed('boot\x0e log\x0f ');
    detector.feed('model: loa');
    detector.feed('ding\n');
    expect(detector.isStartupPending()).toBe(true);

    // Push > 8 KiB of plain text through the rolling window (also testing ESC eviction).
    detector.feed('\x1b[32mcolored-line\x1b[0m\n');
    for (let i = 0; i < 45; i++) {
      detector.feed(`startup-log-line-${String(i).padStart(3, '0')}: ${'a'.repeat(200)}\n`);
    }
    expect(detector.isStartupPending()).toBe(true);

    // Split ready banner across two plain chunks after the window has rolled.
    detector.feed('model: rea');
    expect(detector.isStartupComplete()).toBe(false);
    detector.feed('dy\n');
    expect(detector.isStartupComplete()).toBe(true);
    expect(detector.isStartupPending()).toBe(false);

    // Once complete, later loading text never re-arms startup.
    detector.feed('quoted model: loading');
    expect(detector.isStartupPending()).toBe(false);
    expect(detector.isStartupComplete()).toBe(true);

    detector.dispose();
  });

  it('publishes held program-status terminal once startup ready arrives in authority mode and preserves heuristic tail', () => {
    const detector = new IdleDetector(makeCli({
      readyPattern: /❯/,
      startupPendingPattern: /model:\s+loading/,
      startupReadyPattern: /model:\s+ready/,
    }));
    const onIdle = vi.fn();
    detector.onIdle(onIdle);

    // Loading banner observed, then OSC reports done while startup is still pending.
    detector.feed('model: loading\n');
    detector.observeProgramStatus({ state: 'done' });
    expect(detector.programStatusActive()).toBe(true);
    expect(onIdle).not.toHaveBeenCalled();

    // Prompt + ready banner arrive during authority mode (single stripped pass shared).
    detector.feed('\x1b[32mmodel: ready\x1b[0m\n❯ ');
    expect(detector.isStartupComplete()).toBe(true);
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(onIdle).toHaveBeenCalledWith('program-status');

    // Reset + clear authority: heuristic tail retains ready evidence when fed in authority mode.
    detector.reset();
    detector.observeProgramStatus({ state: 'working' });
    detector.feed('working...\n❯ ');
    detector.observeProgramStatus({ state: 'clear' });
    vi.advanceTimersByTime(3_500);
    expect(onIdle).toHaveBeenCalledTimes(2);
    expect(onIdle).toHaveBeenLastCalledWith('screen');

    detector.dispose();
  });
});

// ─── High-frequency feed() stress & state transition accuracy ─────────────

describe('IdleDetector: high-frequency feed() accuracy', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('accurately tracks static-busy latch, completion, spinner guard, and transitions under high-frequency feed()', () => {
    const detector = new IdleDetector(makeCli({
      readyPattern: /❯/,
      idleToBusyPattern: /Working\.\.\./,
      staticBusyPattern: /Queued for capacity/,
      staticBusyClearPattern: /❯/,
      completionPattern: /TURN_DONE/,
    }));
    const onIdle = vi.fn();
    const onBusy = vi.fn();
    detector.onIdle(onIdle);
    detector.onBusy(onBusy);

    // 1. High-frequency plain-text stream with occasional ANSI + spinner frames.
    for (let i = 0; i < 1_000; i++) {
      if (i % 50 === 0) {
        detector.feed(`\x1b[36m[${i}]\x1b[0m ⠋ streaming token ${i}\n`);
      } else {
        detector.feed(`plain log line ${i}: payload text without escape sequences\n`);
      }
    }
    vi.advanceTimersByTime(10_000);
    // readyPattern not yet seen -> stays busy.
    expect(onIdle).not.toHaveBeenCalled();

    // 2. Enter capacity queue, followed by hundreds of noise chunks (latch must hold).
    detector.feed('Queued for capacity\n');
    for (let i = 0; i < 300; i++) {
      detector.feed(`queue heartbeat ${i}\n`);
    }
    // Even a completion marker cannot bypass an active static-busy latch.
    detector.feed('TURN_DONE');
    vi.advanceTimersByTime(10_000);
    expect(onIdle).not.toHaveBeenCalled();

    // 3. Composer redraw clears latch and fires idle after quiescence.
    detector.feed('\x1b[2K❯ Ask anything');
    vi.advanceTimersByTime(2_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(onIdle).toHaveBeenLastCalledWith('screen');

    // 4. First chunk after idle (empty tail -> !tailDiffers fast path) flips busy on explicit marker.
    detector.feed('Working...');
    expect(onBusy).toHaveBeenCalledTimes(1);
    expect(detector.isIdleNow()).toBe(false);

    // 5. Completion marker with spinner glyph in the same chunk must NOT trip spinner guard.
    detector.feed('· TURN_DONE');
    vi.advanceTimersByTime(500);
    expect(onIdle).toHaveBeenCalledTimes(2);

    detector.dispose();
  });

  it('keeps weak/strong ready evidence accurate when outputTail equals stripped on the first chunk', () => {
    const detector = new IdleDetector(makeCli({
      readyPattern: /(?:^|[\n\r]|(?<![─━])[─━]{3,})\s*❯/,
      readyPatternStrong: /(?:^|[\n\r])\s*❯/,
    }));

    // Single first chunk (outputTail === stripped, !tailDiffers) -> weak match.
    detector.feed('──────❯ Ask');
    expect(detector.isReadyEvidenceWeak()).toBe(true);

    // Subsequent chunk upgrades to strong.
    detector.feed('\n❯ Ask');
    expect(detector.isReadyEvidenceWeak()).toBe(false);

    // Reset and verify first chunk strong match directly.
    detector.reset();
    detector.feed('❯ Ask');
    expect(detector.isReadyEvidenceWeak()).toBe(false);

    detector.dispose();
  });
});
