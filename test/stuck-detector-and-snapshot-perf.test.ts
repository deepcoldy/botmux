/**
 * Pure behavioral tests for single-viewport stuck-detector scanning,
 * pre-sorted footer matching, zero-scrollback transient terminal construction,
 * snapshotFingerprint, and renderSnapshotToPng.
 */
import { createHash } from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/utils/screenshot-renderer.js', () => ({
  captureToPng: vi.fn(async () => Buffer.from('MOCK_PNG')),
}));

import {
  classifyStuckPage,
  matchHookReviewScreen,
  shouldHoldInputForHookReview,
  shouldHoldInputForStuckPage,
} from '../src/utils/stuck-detector.js';
import {
  buildTransientTerminal,
  renderSnapshotToPng,
  snapshotFingerprint,
  snapshotToPng,
  type TransientSnapshot,
} from '../src/utils/transient-snapshot.js';
import { captureToPng } from '../src/utils/screenshot-renderer.js';

const mockedCaptureToPng = vi.mocked(captureToPng);

const STARTUP_BODY = [
  'Hooks need review',
  '2 hooks are new or changed.',
  '› 1. Review hooks',
  '  2. Trust all and continue',
  "  3. Continue without trusting (hooks won't run)",
].join('\n');

const L1_BODY = [
  'Hooks',
  '1 hook needs review before it can run.',
  '› Event        Installed  Active  Review  Description',
  '  PreToolUse   1          0       1       Audit command',
].join('\n');

const L2_BODY = [
  'PreToolUse hooks',
  '1 hook needs review before it can run.',
  'Trust  New hook - review required',
].join('\n');

const MIGRATION_SCREEN = [
  '› Legacy TRAE CLI data detected',
  '› 1. Proceed with selected',
  '  2. Skip for now',
  'Use ↑/↓ to move, space to toggle, 1/2/3/4 to choose, a/n for all/none',
].join('\n');

const TRAEX_LOCK_BODY = [
  '🔒 This conversation is open in another app R to Retry',
  'Owner: PID 4242',
  'Close it there and press R to continue here.',
].join('\n');

const CODEX_LOCK_SCREEN = [
  '🔒 This conversation is open in another app r to retry',
  'Close it there and press R to continue here.',
  'r retry  f fork  esc/^c/q exit  ^t transcript',
].join('\n');

beforeEach(() => {
  mockedCaptureToPng.mockReset();
  mockedCaptureToPng.mockResolvedValue(Buffer.from('MOCK_PNG'));
});

describe('stuck-detector single-viewport classification and boundary behavior', () => {
  it.each([
    ['empty string', ''],
    ['blank lines only', '   \n\t\n  \r\n'],
    ['non-printing ANSI escapes only', '\x1b[32m\x1b[0m\n\x1b]0;codex\x07\n\x1b[2 q\r\n'],
  ])('returns undefined / false for %s', (_label, snapshot) => {
    expect(classifyStuckPage(snapshot)).toBeUndefined();
    expect(matchHookReviewScreen(snapshot)).toBeUndefined();
    expect(shouldHoldInputForHookReview(snapshot)).toBe(false);
    expect(shouldHoldInputForStuckPage(snapshot)).toBe(false);
  });

  it('classifies all codex-family blocking pages behind tall ANSI scrollback and trailing non-printing lines', () => {
    const historyPrefix = Array.from(
      { length: 220 },
      (_, i) => `\x1b[38;5;244mhistory line ${i}\x1b[0m`,
    ).join('\n');
    const trailingNoise = '\n\x1b]0;window-title\x07\n\x1b[2 q\n   \r\n\n';

    const cases: Array<{
      name: string;
      screen: string;
      expectedPage: ReturnType<typeof classifyStuckPage>;
      expectedHookHold: boolean;
    }> = [
      {
        name: 'hook review startup',
        screen: `${STARTUP_BODY}\nenter confirm · esc skip`,
        expectedPage: 'hook review startup',
        expectedHookHold: true,
      },
      {
        name: 'hook review level 1',
        screen: `${L1_BODY}\nt trust all · enter review · esc close`,
        expectedPage: 'hook review level 1',
        expectedHookHold: true,
      },
      {
        name: 'hook review level 2',
        screen: `${L2_BODY}\nt trust · esc back`,
        expectedPage: 'hook review level 2',
        expectedHookHold: true,
      },
      {
        name: 'cli migration menu',
        screen: MIGRATION_SCREEN,
        expectedPage: 'cli migration menu',
        expectedHookHold: false,
      },
      {
        name: 'codex 0.164 session lock',
        screen: CODEX_LOCK_SCREEN,
        expectedPage: 'session lock',
        expectedHookHold: false,
      },
      {
        name: 'traex 0.213 session lock',
        screen: `${TRAEX_LOCK_BODY}\nr retry · esc/ctrl+c/q exit · ctrl+o transcript`,
        expectedPage: 'session lock',
        expectedHookHold: false,
      },
      {
        name: 'traex 0.214 session lock',
        screen: `${TRAEX_LOCK_BODY}\nr retry | ←/esc dashboard | ctrl+c/q exit | ctrl+o transcript`,
        expectedPage: 'session lock',
        expectedHookHold: false,
      },
    ];

    for (const tc of cases) {
      const fullSnapshot = `${historyPrefix}\n${tc.screen}${trailingNoise}`;
      expect(classifyStuckPage(fullSnapshot), tc.name).toBe(tc.expectedPage);
      expect(shouldHoldInputForStuckPage(fullSnapshot), tc.name).toBe(true);
      expect(shouldHoldInputForHookReview(fullSnapshot), tc.name).toBe(tc.expectedHookHold);
    }
  });

  describe('footer normalization and pre-sorted set matching boundaries', () => {
    it.each([
      ['L1 reversed hint order with ·', L1_BODY, 'esc close · enter review · t trust all', 'hook review level 1'],
      ['L1 mixed case, Press prefix, to-words and ;', L1_BODY, '  PRESS  ESC TO CLOSE ; T TO TRUST ALL ; ENTER TO REVIEW HOOKS  ', 'hook review level 1'],
      ['L1 pipe separator with extra spaces', L1_BODY, 'enter review hooks  |  esc close  |  t trust all', 'hook review level 1'],
      ['L2 reversed order with or separator', L2_BODY, 'Press esc to go back or t to trust', 'hook review level 2'],
      ['L2 0.162+ reversed with ·', L2_BODY, 'esc back · t trust', 'hook review level 2'],
      ['startup reversed order with or', STARTUP_BODY, 'Press esc to go back or enter to confirm', 'hook review startup'],
      ['startup 0.162+ reversed with |', STARTUP_BODY, 'esc skip | enter confirm', 'hook review startup'],
      ['session lock 0.213 reversed order', TRAEX_LOCK_BODY, 'ctrl+o transcript · esc/ctrl+c/q exit · r retry', 'session lock'],
      ['session lock 0.214 reversed order', TRAEX_LOCK_BODY, 'ctrl+o transcript | ctrl+c/q exit | ←/esc dashboard | r retry', 'session lock'],
    ] as const)('accepts equivalent footer: %s', (_label, body, footer, expected) => {
      const snapshot = `${body}\n${footer}`;
      expect(classifyStuckPage(snapshot)).toBe(expected);
      expect(shouldHoldInputForHookReview(snapshot)).toBe(expected.startsWith('hook review'));
    });

    it.each([
      ['L1 missing one hint', L1_BODY, 't trust all · esc close'],
      ['L1 extra unexpected hint', L1_BODY, 't trust all · enter review · esc close · q quit'],
      ['L1 duplicated hint', L1_BODY, 't trust all · t trust all · enter review · esc close'],
      ['L2 post-trust toggle footer', L2_BODY, 'space/enter toggle · esc back'],
      ['L2 duplicate hint without esc', L2_BODY, 't trust · t trust'],
      ['startup extra hint', STARTUP_BODY, 'enter confirm · esc skip · q quit'],
      ['startup missing hint', STARTUP_BODY, 'enter confirm'],
      ['session lock missing transcript hint', TRAEX_LOCK_BODY, 'r retry · esc/ctrl+c/q exit'],
      ['session lock extra hint', TRAEX_LOCK_BODY, 'r retry · esc/ctrl+c/q exit · ctrl+o transcript · f fork'],
    ] as const)('rejects non-exact footer: %s', (_label, body, footer) => {
      const snapshot = `${body}\n${footer}`;
      expect(classifyStuckPage(snapshot)).toBeUndefined();
      expect(shouldHoldInputForHookReview(snapshot)).toBe(false);
    });
  });

  it('preserves claude auto mode billing classification', () => {
    const claudeBilling = [
      "We're changing auto mode to no longer charge for classifier requests in Claude Code.",
      "However, this session isn't eligible because your requests go through a proxy",
      "which isn't compatible with this update. As a result, its classifier requests are billed as before.",
      'Learn more: https://code.claude.com/docs/en/auto-mode-classifier-billing',
      'Enter to continue · Esc to cancel',
    ].join('\n');
    expect(classifyStuckPage(claudeBilling, 'claude')).toBe('claude auto mode billing');
    expect(classifyStuckPage(claudeBilling, 'codex-family')).toBeUndefined();
  });
});

describe('transient-snapshot zero-scrollback terminal and reusable render seams', () => {
  it('buildTransientTerminal configures scrollback === 0 and preserves full-height row 0 without scrolling', async () => {
    const rows = 24;
    const lines = Array.from({ length: rows }, (_, i) => `row-${i}`);
    const snap: TransientSnapshot = {
      cols: 80,
      rows,
      ansi: `${lines.join('\r\n')}\r\n`,
    };

    const terminal = await buildTransientTerminal(snap);
    try {
      expect(terminal.options.scrollback).toBe(0);
      expect(terminal.buffer.active.baseY).toBe(0);
      expect(terminal.buffer.active.length).toBe(rows);
      expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe('row-0');
      expect(terminal.buffer.active.getLine(rows - 1)?.translateToString(true)).toBe(`row-${rows - 1}`);
    } finally {
      terminal.dispose();
    }
  });

  it('buildTransientTerminal resolves cleanly on newline-only ANSI', async () => {
    const terminal = await buildTransientTerminal({ cols: 80, rows: 10, ansi: '\r\n' });
    try {
      expect(terminal.options.scrollback).toBe(0);
      expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe('');
    } finally {
      terminal.dispose();
    }
  });

  it('snapshotFingerprint returns ${cols}x${rows}:${md5(ansi)} and detects dimension or ANSI changes', () => {
    const base: TransientSnapshot = { cols: 160, rows: 50, ansi: '\x1b[32mready\x1b[0m\r\n' };
    const expectedHash = createHash('md5').update(base.ansi).digest('hex');

    const fp = snapshotFingerprint(base);
    expect(fp).toBe(`160x50:${expectedHash}`);
    expect(snapshotFingerprint({ ...base })).toBe(fp);

    // Dimension changes invalidate fingerprint even with identical ANSI.
    expect(snapshotFingerprint({ ...base, cols: 161 })).not.toBe(fp);
    expect(snapshotFingerprint({ ...base, rows: 51 })).not.toBe(fp);

    // ANSI content or SGR escape changes invalidate fingerprint.
    expect(snapshotFingerprint({ ...base, ansi: '\x1b[31mready\x1b[0m\r\n' })).not.toBe(fp);
    expect(snapshotFingerprint({ ...base, ansi: '\x1b[32mready!\x1b[0m\r\n' })).not.toBe(fp);
  });

  it('renderSnapshotToPng renders a pre-captured snapshot via a scrollback=0 terminal and preserves snapshotToPng behavior', async () => {
    let observedScrollback: number | undefined;
    mockedCaptureToPng.mockImplementationOnce(async (terminal) => {
      observedScrollback = terminal.options.scrollback;
      return Buffer.from('RENDERED_PNG');
    });

    const snap: TransientSnapshot = {
      cols: 100,
      rows: 30,
      ansi: 'first line\r\nsecond line\r\n',
    };
    const rendered = await renderSnapshotToPng(snap);
    expect(observedScrollback).toBe(0);
    expect(rendered.png.toString()).toBe('RENDERED_PNG');
    expect(rendered.ansi).toBe(snap.ansi);
    expect(rendered.cols).toBe(100);
    expect(rendered.rows).toBe(30);
    expect(rendered.content).toContain('first line');
    expect(rendered.content).toContain('second line');
    expect(mockedCaptureToPng).toHaveBeenCalledWith(
      expect.anything(),
      { cols: 100, rows: 30, startY: 0 },
    );

    // snapshotToPng remains 100% compatible with observe backends.
    mockedCaptureToPng.mockResolvedValueOnce(Buffer.from('BACKEND_PNG'));
    const backend = {
      getPaneSize: () => ({ cols: 120, rows: 40 }),
      captureCurrentScreen: () => '',
      captureViewport: () => 'backend frame\r\n',
    };
    const fromBackend = await snapshotToPng(backend, 80, 24);
    expect(fromBackend).not.toBeNull();
    expect(fromBackend!.png.toString()).toBe('BACKEND_PNG');
    expect(fromBackend!.cols).toBe(120);
    expect(fromBackend!.rows).toBe(40);
    expect(fromBackend!.ansi).toBe('backend frame\r\n');
    expect(fromBackend!.content).toContain('backend frame');
  });
});
