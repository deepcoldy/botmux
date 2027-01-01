import { describe, expect, it } from 'vitest';
import { createTraexAdapter, TRAEX_SPINNER_LABELS, traexQueuedTypeAheadVisible, traexScreenShowsNoPendingInput } from '../src/adapters/cli/traex.js';
import {
  TRAEX_EMPTY_COMPOSER_HINTS,
  traexActiveEmptyComposerReady,
  traexViewportFooterBusy,
  traexRestoredComposerReady,
  traexCurrentActivityRows,
  traexComposerHoldsInput,
  traexSessionRenameSurface,
  traexModelPickerPage,
} from '../src/adapters/cli/traex-footer.js';
import { parseCapturedScreenRows } from '../src/utils/captured-screen-rows.js';

const adapter = createTraexAdapter('/bin/traex');
/** The worker's real entry point: full authoritative viewport via getter. */
const busy = (screen: string) => adapter.isSessionBusy!({ sessionId: 's', getCurrentScreen: () => screen });

const RULE = '─'.repeat(60);
const BAR = '  tape-model · Context 99% left · /tmp/w   ☢ Full Access (shift+tab to cycle) · ← for agents';
const BANNER = [
  '╭───────────────────────────────────────────────╮',
  '│ █ ◆ ◆ █  TRAE CLI (v0.209.1)                  │',
  '│ model:       tape-model   /model to change    │',
  '╰───────────────────────────────────────────────╯',
];
/** Rule row as seen by each capture path: tmux (─ run), renderer
 *  (cleanBoxDrawing blanks it), stale diff-repaint glyphs (recorded). */
const RULE_ROWS = [RULE, '', ' 只回复一个词：好。不要调用任何工具。'];

function screen(body: string[], rule: string, composer = ['❯ Summarize recent commits']): string {
  return [...BANNER, '', ...body, rule, ...composer, '', BAR].join('\n');
}

const STATUSES = [
  '❖ Working… (1s • esc to interrupt)',
  '⋄ Working… (0s • esc to interrupt)',
  '◆ Thinking… (2s • esc to interrupt • thought for 0s)',
  '✧ Working… (3s • ↓ 9 tokens • esc to interrupt)',
  // Diff-repaint spelling observed in the raw PTY stream.
  '◈ Thinking… (3s • esc to interupt • thought for 0s)',
  '◈ Working… (1m 5s • esc to interrupt)',
];

// Rows captured from a live traecli 0.209.1 pane (xterm-headless 160x50,
// banner trimmed, model/path replaced): the user asked for a code block
// holding a full footer example, then a multi-line draft quoting one.
const LIVE_USER_TURN = [
  '▍ 请原样输出下面这个代码块，不要调用任何工具，不要加别的话：',
  '▍ ```',
  '▍ ❖ Working… (1s • esc to interrupt)',
  '▍ ────────────',
  '▍ ❯ Ask TraeCode CLI to do anything',
  '▍ ```',
];
const LIVE_REPLY = [
  '◆ The user is asking me to output a code block exactly as provided.',
  '  The content is:',
  '  ❖ Working… (1s • esc to interrupt)',
  '  ────────────',
  '  ❯ Ask TraeCode CLI to do anything',
  '  I\'ll output it exactly.',
  '◆ ❖ Working… (1s • esc to interrupt)',
  '  ────────────',
  '  ❯ Ask TraeCode CLI to do anything',
];
const LIVE_BAR = '  tape-model · Context 99% left · /tmp/w                                                ☢ Full Access (shift+tab to cycle) · ← for agents';
const LIVE_TITLED_RULE = `${'─'.repeat(136)} Output code block ─`;
const LIVE_BOTTOM_RULE = '─'.repeat(160);

describe('active TRAE empty composer admission', () => {
  it('recognizes a resolved empty composer while model activity is visible', () => {
    const viewport = [
      '▍ current task', '◆ Working… (2s • esc to interrupt)', RULE,
      '❯ Use /skills to list available skills', RULE,
      '  Seed-Evolving high · Context 99% left · /tmp/w',
      '  ☢ Full Access · ? for shortcuts · ← for agents',
    ].join('\n');
    expect(traexActiveEmptyComposerReady(viewport)).toBe(true);
    expect(traexActiveEmptyComposerReady(viewport.replace('Use /skills to list available skills', '/rename title'))).toBe(false);
    expect(traexActiveEmptyComposerReady(viewport.replace('Use /skills to list available skills', '[Pasted Content 120 chars]'))).toBe(false);
  });

  it.each(['Queued for capacity', 'Queued for next turn', 'Reviewing approval request'])
    ('does not grant type-ahead from %s activity', label => {
      expect(traexActiveEmptyComposerReady([
        `◆ ${label}… (2s • esc to interrupt)`, RULE, '❯ Explain this codebase', RULE,
        '  Seed-Evolving high · Context 99% left · /tmp/w',
        '  ☢ Full Access · ? for shortcuts · ← for agents',
      ].join('\n'))).toBe(false);
    });

  it('retains unknown and provisional footer blocking', () => {
    const top = ['◆ Working… (2s • esc to interrupt)', RULE, '❯ Explain this codebase', RULE];
    expect(traexActiveEmptyComposerReady([...top, '  ? for shortcuts'].join('\n'))).toBe(false);
    expect(traexActiveEmptyComposerReady([...top, '  an unknown native footer'].join('\n'))).toBe(false);
    expect(traexActiveEmptyComposerReady([...top, '  loading · Context 99% left'].join('\n'))).toBe(false);
  });

  it('recognizes the existing native truncated status row while retaining unknown and loading rejection', () => {
    const top = ['◆ Working… (2s • esc to interrupt)', RULE, '❯ Explain this codebase', RULE];
    const viewport = [...top, '  Seed-Evolving · ~/dev/workspaces/long-merchant-subsi…', '  ☢ Full Access · ? for shortcuts · ← for agents'].join('\n');
    expect(traexActiveEmptyComposerReady(viewport)).toBe(true);
    expect(traexActiveEmptyComposerReady(viewport.replace('Seed-Evolving', 'loading'))).toBe(false);
    expect(traexActiveEmptyComposerReady(viewport.replace('Seed-Evolving · ~/dev/workspaces/long-merchant-subsi…', 'unknown native footer…'))).toBe(false);
  });
});

describe('TraeX 0.209 viewport footer busy evidence', () => {
  it('matches the recorded live pane: mid-turn busy, settled idle, draft idle', () => {
    const midTurn = [
      ...LIVE_USER_TURN,
      '✦ Working… (3s • esc to interrupt)',
      `${'─'.repeat(93)} 请原样输出下面这个代码块，不要调用任何工具，不要加别的话： \`\`\` ❖ ─`,
      '❯ Explain this codebase',
      LIVE_BOTTOM_RULE,
      LIVE_BAR,
    ];
    expect(busy(midTurn.join('\n'))).toBe(true);

    const settled = [
      ...LIVE_USER_TURN, ...LIVE_REPLY,
      '  Worked for 6s • 5:20 AM',
      LIVE_TITLED_RULE,
      '❯ Explain this codebase',
      LIVE_BOTTOM_RULE,
      LIVE_BAR,
    ];
    expect(busy(settled.join('\n'))).toBe(false);

    const draft = [
      ...LIVE_USER_TURN, ...LIVE_REPLY,
      '  Worked for 6s • 5:20 AM',
      LIVE_TITLED_RULE,
      '❯ draft first line',
      '  ❖ Working… (1s • esc to interrupt)',
      '  ────',
      '  ❯ quoted prompt',
      '  last line',
      LIVE_BOTTOM_RULE,
      LIVE_BAR,
    ];
    expect(busy(draft.join('\n'))).toBe(false);
    // The renderer's cleanBoxDrawing view of the same panes.
    const clean = (rows: string[]) => rows
      .map(r => r.replace(/[─━│┌┐└┘├┤┬┴┼╭╮╯╰]/g, ' ').replace(/  +/g, ' ').trimEnd()).join('\n');
    expect(busy(clean(midTurn))).toBe(true);
    expect(busy(clean(settled))).toBe(false);
    expect(busy(clean(draft))).toBe(false);
  });

  it('accepts every compiled-in spinner label, punctuation included', () => {
    for (const label of TRAEX_SPINNER_LABELS) {
      const status = label.endsWith('…') ? `❖ ${label} (12s • esc to interrupt)` : `❖ ${label}… (12s • esc to interrupt)`;
      expect(busy(screen([status], RULE)), status).toBe(true);
    }
    expect(busy(screen(["❖ Shh, it's thinking… (12s • esc to interrupt)"], ''))).toBe(true);
  });

  it('ignores a reply whose first line is a status example ("◆ ❖ Working…")', () => {
    for (const rule of RULE_ROWS) {
      expect(busy(screen(['◆ ❖ Working… (1s • esc to interrupt)'], rule))).toBe(false);
      expect(busy(screen(['◆ ❖ Working… (1s • esc to interrupt)', '  ────'], rule, ['❯ x']))).toBe(false);
    }
  });

  it('recognises the live status row above the composer on every capture shape', () => {
    for (const status of STATUSES) {
      for (const rule of RULE_ROWS) {
        const s = screen(['▍ 只回复一个词：好。', '', '◆ 好', '', status], rule);
        expect(busy(s), `${status} / ${JSON.stringify(rule)}`).toBe(true);
      }
    }
    // tmux capture-pane -e keeps SGR codes at row starts.
    expect(busy(screen(['\x1b[38;5;2m\x1b[1m❖\x1b[0m Working… (1s • esc to interrupt)'], RULE))).toBe(true);
  });

  it('stays idle on a settled turn and the idle composer', () => {
    for (const rule of RULE_ROWS) {
      expect(busy(screen(['◆ 好', '', '  Worked for 3s • 11:08 PM'], rule))).toBe(false);
      expect(busy(screen(['◆ 好'], rule))).toBe(false);
    }
    expect(busy(BANNER.join('\n'))).toBe(false);
    expect(busy('')).toBe(false);
    // No getter = non-authoritative backend (ZMX history): never claim busy.
    expect(adapter.isSessionBusy!({ sessionId: 's' })).toBe(false);
    expect(adapter.isSessionBusy!({ sessionId: 's', getCurrentScreen: () => { throw new Error('capture'); } })).toBe(false);
  });

  // Every repro below reached busyPattern / idleToBusyPattern in an earlier
  // regex-only design and would make deferPromptReadyWhileBusy veto an idle
  // session indefinitely.
  it('ignores replies quoting the interrupt hint or a status line', () => {
    for (const rule of RULE_ROWS) {
      for (const quoted of [
        '◆ Press Escape to cancel the current request (esc to interrupt).',
        '◆ Working… (see docs • esc to interrupt)',
        '◆ 处理中 (2s • esc to interrupt)',
        '◆ The footer shows ❖ Working… (1s • esc to interrupt) while busy',
      ]) {
        expect(busy(screen([quoted, '', '  Worked for 3s • 11:08 PM'], rule)), quoted).toBe(false);
      }
    }
  });

  it('ignores a status example printed on its own line in a completed reply', () => {
    for (const rule of RULE_ROWS) {
      expect(busy(screen(['◆ The footer looks like:', '    ❖ Working… (1s • esc to interrupt)', '', '  Worked for 3s • 11:08 PM'], rule))).toBe(false);
      expect(busy(screen(['    ❖ Working… (1s • esc to interrupt)', '  Worked for 3s • 11:08 PM'], rule))).toBe(false);
    }
  });

  it('ignores a whole fenced footer example above the real settled row (warm restore)', () => {
    for (const rule of RULE_ROWS) {
      expect(busy(screen([
        '◆ The footer looks like this while a turn runs:',
        '    ❖ Working… (1s • esc to interrupt)',
        `    ${rule}`,
        '    ❯ Ask TraeCode CLI to do anything',
        '',
        '  Worked for 3s • 11:08 PM',
      ], rule))).toBe(false);
    }
  });

  it('ignores a footer example inside the composer, including long drafts', () => {
    const quotedFooter = ['  ❖ Working… (1s • esc to interrupt)', `  ${RULE}`, '  ❯ Ask TraeCode CLI to do anything'];
    for (const rule of RULE_ROWS) {
      expect(busy(screen(['◆ 好', '', '  Worked for 3s • 11:08 PM'], rule, ['❯ Please explain this footer:', ...quotedFooter]))).toBe(false);
      expect(busy(screen(['◆ 好', '', '  Worked for 3s • 11:08 PM'], rule, ['❯ Explain "❖ Working… (1s • esc to interrupt)"']))).toBe(false);
      // A draft long enough to push the real composer row out of
      // busyProbeRegion()'s tail; the full viewport still sees it.
      const longDraft = ['❯ line 0', ...Array.from({ length: 24 }, (_, i) => `  line ${i + 1}`), ...quotedFooter];
      expect(busy(screen(['◆ 好', '', '  Worked for 3s • 11:08 PM'], rule, longDraft))).toBe(false);
    }
  });

  it('is a pure line parser (no catastrophic backtracking on hostile rows)', () => {
    const hostile = [
      ...Array.from({ length: 50 }, () => `◆ Working… (1s • ${'esc to interrupt '.repeat(40)}`),
      `◆ ${'x'.repeat(100_000)}`,
    ].join('\n');
    const started = performance.now();
    traexViewportFooterBusy(`${hostile}\n${RULE}\n❯ x`);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

// TraeX 0.223.0 renamed the context meter to "Context 100% unused". The
// unrecognised word made the resolved empty-composer footer fail every
// MODEL_CONTEXT_ROW gate, so the first queued prompt stayed parked.
const UNUSED_BAR = '  tape-model · Context 100% unused · /tmp/w';
const FOOTER_HINT = '  ☢ Full Access · ? for shortcuts · ← for agents';

function readyViewport(contextRow: string, hintRow = FOOTER_HINT): string {
  return [
    ...BANNER,
    'Good morning, engineer',
    RULE,
    '❯ Ask TraeCode CLI to do anything',
    RULE,
    contextRow,
    hintRow,
  ].join('\n');
}

describe('TraeX 0.223.0 Context unused meter', () => {
  it.each([
    ['left', '  tape-model · Context 99% left · /tmp/w'],
    ['used', '  tape-model · Context 0% used · /tmp/w'],
    ['unused', UNUSED_BAR],
    ['em-dash', '  tape-model · Context —'],
    ['en-dash', '  tape-model · Context –'],
    ['hyphen', '  tape-model · Context -'],
  ])('recognizes the %s context cell in the resolved empty-composer footer', (_label, contextRow) => {
    const screen = readyViewport(contextRow);
    expect(traexRestoredComposerReady(screen)).toBe(true);
    expect(traexRestoredComposerReady(screen, { requireThreadReady: true })).toBe(true);
  });

  it('admits the exact 0.223.0 empty-composer surface and never calls it a draft', () => {
    const screen = readyViewport(UNUSED_BAR);
    expect(traexRestoredComposerReady(screen)).toBe(true);
    expect(traexActiveEmptyComposerReady([
      '◆ Working… (2s • esc to interrupt)', RULE,
      '❯ Use /skills to list available skills', RULE,
      UNUSED_BAR, FOOTER_HINT,
    ].join('\n'))).toBe(true);
    // An empty composer must not be claimed by the draft matcher.
    expect(traexComposerHoldsInput(screen, 'please do the thing')).toBe(false);
  });

  it('still blocks a real draft when the footer uses unused', () => {
    const draft = [
      ...BANNER, RULE,
      '❯ fix the failing unused-meter parser',
      RULE, UNUSED_BAR, FOOTER_HINT,
    ].join('\n');
    expect(traexRestoredComposerReady(draft)).toBe(false);
    expect(traexActiveEmptyComposerReady([
      '◆ Working… (2s • esc to interrupt)', RULE,
      '❯ fix the failing unused-meter parser', RULE,
      UNUSED_BAR, FOOTER_HINT,
    ].join('\n'))).toBe(false);
    expect(traexComposerHoldsInput(draft, 'fix the failing unused-meter parser')).toBe(true);
  });

  it('rejects a Context 100% unused line quoted in transcript instead of the live footer', () => {
    // The only unused cell is an indented transcript quote; the live footer is
    // the provisional shortcut-only row with no initialized content above.
    const quoted = [
      '◆ The new footer is:',
      '  tape-model · Context 100% unused · /tmp/w',
      RULE,
      '❯ Ask TraeCode CLI to do anything',
      RULE,
      '  ? for shortcuts',
    ].join('\n');
    expect(traexRestoredComposerReady(quoted, { requireThreadReady: true })).toBe(false);
    // A mid-draft mention of the meter is draft text, not a footer cell.
    const inDraft = [
      ...BANNER, RULE,
      '❯ explain what Context 100% unused means',
      RULE, UNUSED_BAR, FOOTER_HINT,
    ].join('\n');
    expect(traexRestoredComposerReady(inDraft)).toBe(false);
  });

  it('recognizes the unused native footer in traexCurrentActivityRows panel geometry', () => {
    const screen = [
      '◆ Working… (3s • esc to interrupt)',
      'Send after tool call · esc to interrupt and send · ↑ to edit',
      '❯ queued user text',
      '  continuation line',
      '',
      RULE,
      '❯ Ask TraeCode CLI to do anything',
      RULE,
      UNUSED_BAR,
      FOOTER_HINT,
    ].join('\n');
    // The verified Send-after-tool-call panel bounds activity to rows above it.
    expect(traexCurrentActivityRows(screen)).toEqual(['◆ Working… (3s • esc to interrupt)']);
    // Same geometry with an unrecognized meter word: nativeFooter is false and
    // the function falls back to the plain tail (composer/footer included).
    const bogus = screen.replace('Context 100% unused', 'Context 100% frobnicate');
    const tail = traexCurrentActivityRows(bogus);
    expect(tail).toContain('❯ Ask TraeCode CLI to do anything');
    expect(tail).not.toEqual(['◆ Working… (3s • esc to interrupt)']);
  });

  it('recognizes unused in the legacy queued next-turn parking surface', () => {
    const parked = '⠋ Any second now…\nQueued for next turn\nContext 65% unused';
    expect(traexQueuedTypeAheadVisible(parked)).toBe(true);
    expect(traexQueuedTypeAheadVisible('⠋ Any second now…\nQueued for next turn\n  model · Context 65% unused')).toBe(true);
    // Existing strict geometry is unchanged: no trailing cwd cell, no dash,
    // and no adjacent progress row means no parking admission.
    expect(traexQueuedTypeAheadVisible('⠋ Any second now…\nQueued for next turn\nContext 65% unused · /tmp/w')).toBe(false);
    expect(traexQueuedTypeAheadVisible('⠋ Any second now…\nQueued for next turn\nContext —')).toBe(false);
    expect(traexQueuedTypeAheadVisible('ordinary prose\nQueued for next turn\nContext 65% unused')).toBe(false);
    expect(traexQueuedTypeAheadVisible('⠋ Any second now…\nQueued for next turn\nContext 65% frobnicate')).toBe(false);
  });

  it('rejects malformed dash meter shapes', () => {
    for (const bad of [
      '  tape-model · Context --',
      '  tape-model · Context -x',
      '  tape-model · Context –x',
    ]) {
      expect(traexRestoredComposerReady(readyViewport(bad)), bad).toBe(false);
    }
  });

  it('uses left/unused in the unanchored byte-stream ready arms but keeps used out', () => {
    expect(adapter.readyPattern!.test('Context 100% unused')).toBe(true);
    expect(adapter.readyPatternStrong!.test('Context 100% unused')).toBe(true);
    expect(adapter.readyPattern!.test('Context 100% left')).toBe(true);
    // The unanchored meter arm deliberately stays narrow: bare `N% used` is
    // common disk/memory output, while the geometry-anchored footer predicate
    // still accepts the used wording (covered above).
    expect(adapter.readyPattern!.test('Context 100% used')).toBe(false);
    expect(adapter.readyPatternStrong!.test('Context 100% used')).toBe(false);
    // The meter alone must not clear the static-busy latch: clearing stays
    // exclusive to a real composer glyph/rule evidence.
    expect(adapter.staticBusyClearPattern!.test('Context 100% unused')).toBe(false);
    expect(adapter.staticBusyClearPattern!.test('Context 100% left')).toBe(false);
  });
});

// Resuming an old session can paint the restored composer before context usage
// returns: the cell renders the native "Context pending" label (exact lowercase
// wording verified in the 0.225.0 binary) instead of a percentage or dash. An
// unrecognized cell made MODEL_CONTEXT_ROW fail; the draft scanner then swallowed
// the rule and the status row into a fake draft and held every queued message
// behind the "dialog or unsubmitted draft" guard until the footer refreshed.
const PENDING_BAR = '  tape-model · Context pending · /tmp/w';
const PENDING_BARE_HINT = '  ? for shortcuts';
const PENDING_RENAME_COMMAND = '/rename pending footer';

function pendingViewport(options: {
  composer?: string;
  contextRow?: string;
  hintRow?: string;
  above?: string[];
} = {}): string {
  const composer = options.composer ?? '❯ Explain this codebase';
  const contextRow = options.contextRow ?? PENDING_BAR;
  const hintRow = options.hintRow ?? PENDING_BARE_HINT;
  const above = options.above ?? [
    ...BANNER,
    '  Worked for 6s • 5:20 AM',
  ];
  return [...above, RULE, composer, RULE, contextRow, hintRow].join('\n');
}

function pendingNativePlaceholderEvidence(screen: string) {
  const rows = screen.split('\n');
  const y = rows.findIndex(row => /^[›❯](?:[ \t]|$)/.test(row));
  const prompt = rows[y]!;
  const hint = prompt.slice(1).trim();
  const styled = screen.replace(prompt, `❯ \x1b[2m${hint}\x1b[0m`);
  return { cursor: { x: 2, y }, cells: parseCapturedScreenRows(styled) };
}

describe('TraeX Context pending after session restore', () => {
  it.each([
    ['bare hint row', PENDING_BARE_HINT],
    ['full access hint row', FOOTER_HINT],
  ])('recognizes the empty restored composer with a %s and never calls it a draft', (_name, hintRow) => {
    const screen = pendingViewport({ hintRow });
    expect(traexRestoredComposerReady(screen)).toBe(true);
    expect(traexRestoredComposerReady(screen, { requireThreadReady: true })).toBe(true);
    expect(traexScreenShowsNoPendingInput(screen)).toBe(true);
    expect(traexSessionRenameSurface(screen, PENDING_RENAME_COMMAND, pendingNativePlaceholderEvidence(screen))).toBe('settled');
    expect(traexComposerHoldsInput(screen, 'please continue')).toBe(false);
  });

  it('fails closed when a non-empty pending hint has no positive placeholder evidence', () => {
    const screen = pendingViewport();
    const cursor = { x: 2, y: screen.split('\n').findIndex(row => row.startsWith('❯')) };
    expect(traexSessionRenameSurface(screen, PENDING_RENAME_COMMAND)).toBe('blocked');
    expect(traexSessionRenameSurface(screen, PENDING_RENAME_COMMAND, { cursor })).toBe('blocked');
  });

  it.each([...TRAEX_EMPTY_COMPOSER_HINTS].filter(Boolean))(
    'keeps a real draft identical to the native hint blocked: %s',
    hint => {
      const screen = pendingViewport({ composer: `❯ ${hint}` });
      const cursor = {
        x: 2 + hint.length,
        y: screen.split('\n').findIndex(row => row === `❯ ${hint}`),
      };
      expect(traexSessionRenameSurface(screen, PENDING_RENAME_COMMAND, { cursor })).toBe('blocked');
    },
  );

  it('uses SGR evidence for a hint-shaped draft when no cursor is available', () => {
    const hint = 'Explain this codebase';
    const prompt = `❯ ${hint}`;
    const screen = pendingViewport({ composer: prompt });
    const dim = screen.replace(prompt, `❯ \x1b[2m${hint}\x1b[0m`);
    const inverseCursor = screen.replace(prompt, `❯ \x1b[7mE\x1b[27m\x1b[2m${hint.slice(1)}\x1b[0m`);
    expect(traexSessionRenameSurface(screen, PENDING_RENAME_COMMAND, {
      cells: parseCapturedScreenRows(dim),
    })).toBe('settled');
    expect(traexSessionRenameSurface(screen, PENDING_RENAME_COMMAND, {
      cells: parseCapturedScreenRows(inverseCursor),
    })).toBe('settled');
    expect(traexSessionRenameSurface(screen, PENDING_RENAME_COMMAND, {
      cells: parseCapturedScreenRows(screen),
    })).toBe('blocked');
    expect(traexSessionRenameSurface(screen, PENDING_RENAME_COMMAND, {
      cells: parseCapturedScreenRows(dim.replace(hint, `${hint.slice(0, 7)}\x1b[0m${hint.slice(7)}`)),
    })).toBe('blocked');
  });

  it('requires positive proof only for pending, preserving the percentage-footer fallback', () => {
    const hint = 'Explain this codebase';
    const prompt = `❯ ${hint}`;
    const pending = pendingViewport({ composer: prompt });
    const cursor = { x: 2, y: pending.split('\n').findIndex(row => row === prompt) };
    expect(traexSessionRenameSurface(pending, PENDING_RENAME_COMMAND, {
      cursor, cells: parseCapturedScreenRows(pending),
    })).toBe('blocked');
    const percentage = pending.replace('Context pending', 'Context 99% left');
    expect(traexSessionRenameSurface(percentage, PENDING_RENAME_COMMAND, {
      cursor, cells: parseCapturedScreenRows(percentage),
    })).toBe('settled');
  });

  it('admits type-ahead on a working turn whose footer still shows pending', () => {
    const viewport = [
      '◆ Working… (2s • esc to interrupt)', RULE,
      '❯ Explain this codebase', RULE,
      PENDING_BAR, FOOTER_HINT,
    ].join('\n');
    // The active-empty-composer admission intentionally allows type-ahead while
    // a turn runs; the strict ready/no-pending gates still see the busy row.
    expect(traexActiveEmptyComposerReady(viewport)).toBe(true);
    expect(traexRestoredComposerReady(viewport)).toBe(false);
    expect(traexScreenShowsNoPendingInput(viewport)).toBe(false);
  });

  it('still blocks a real draft when the footer shows pending', () => {
    const screen = pendingViewport({ composer: '❯ fix the pending parser' });
    expect(traexRestoredComposerReady(screen)).toBe(false);
    expect(traexScreenShowsNoPendingInput(screen)).toBe(false);
    expect(traexActiveEmptyComposerReady(screen)).toBe(false);
    expect(traexComposerHoldsInput(screen, 'fix the pending parser')).toBe(true);
    expect(traexSessionRenameSurface(screen, PENDING_RENAME_COMMAND)).toBe('blocked');
  });

  it('keeps a typed rename command unsubmitted with a pending footer', () => {
    const screen = pendingViewport({ composer: `❯ ${PENDING_RENAME_COMMAND}` });
    expect(traexRestoredComposerReady(screen)).toBe(false);
    expect(traexSessionRenameSurface(screen, PENDING_RENAME_COMMAND)).toBe('unsubmitted');
  });

  it('keeps a collapsed paste chip blocked and measurable by its length', () => {
    const screen = pendingViewport({ composer: '❯ [Pasted Content 120 chars]' });
    expect(traexRestoredComposerReady(screen)).toBe(false);
    expect(traexScreenShowsNoPendingInput(screen)).toBe(false);
    expect(traexSessionRenameSurface(screen, PENDING_RENAME_COMMAND)).toBe('blocked');
    expect(traexComposerHoldsInput(screen, 'a'.repeat(120))).toBe(true);
    expect(traexComposerHoldsInput(screen, 'a'.repeat(119))).toBe(false);
  });

  it('keeps the rename confirm dialog owned despite pending text on screen', () => {
    const dialog = [
      '  Rename thread',
      '  Context pending',
      'enter submit | esc back',
    ].join('\n');
    expect(traexSessionRenameSurface(dialog, PENDING_RENAME_COMMAND)).toBe('blocked');
    expect(traexScreenShowsNoPendingInput(dialog)).toBe(false);
  });

  it('keeps the model picker owned despite a pending context cell in its body', () => {
    const picker = [
      RULE,
      '  Select Model and Effort',
      '❯ 1. tape-model high',
      '  2. tape-model standard',
      '  Context pending',
      'enter confirm | esc go back',
    ].join('\n');
    expect(traexSessionRenameSurface(picker, PENDING_RENAME_COMMAND)).toBe('blocked');
    expect(traexModelPickerPage(picker)).toBe('Select Model and Effort');
  });

  it('does not release the composer while a login surface is present', () => {
    const screen = pendingViewport({
      above: ['Sign in to TraeCode CLI', ...BANNER, 'Good morning, engineer'],
    });
    expect(traexRestoredComposerReady(screen, { requireThreadReady: true })).toBe(false);
    expect(traexScreenShowsNoPendingInput(screen)).toBe(false);
  });

  it.each([
    ['model cell loading', '  loading · Context pending · /tmp/w'],
    ['model: loading banner row', PENDING_BAR],
    ['directory: loading row', PENDING_BAR],
  ])('keeps %s unready', (name, contextRow) => {
    const above = name === 'model cell loading'
      ? ['Good morning, engineer']
      : [`${name.startsWith('model') ? 'model' : 'directory'}: loading`];
    const screen = pendingViewport({ contextRow, above });
    expect(traexRestoredComposerReady(screen), name).toBe(false);
    expect(traexRestoredComposerReady(screen, { requireThreadReady: true }), name).toBe(false);
    expect(traexScreenShowsNoPendingInput(screen), name).toBe(false);
  });

  it('keeps Resuming session and interrupt activity unready', () => {
    for (const activity of [
      'Resuming session…',
      '◆ Working… (2s • esc to interrupt)',
    ]) {
      const screen = pendingViewport({ above: [activity] });
      expect(traexRestoredComposerReady(screen, { requireThreadReady: true }), activity).toBe(false);
      expect(traexScreenShowsNoPendingInput(screen), activity).toBe(false);
    }
  });

  it('does not accept a pending cell quoted in transcript above a provisional footer', () => {
    const quoted = [
      '◆ The restored status row reads:',
      '  tape-model · Context pending · /tmp/w',
      RULE,
      '❯ Explain this codebase',
      RULE,
      PENDING_BARE_HINT,
    ].join('\n');
    expect(traexRestoredComposerReady(quoted, { requireThreadReady: true })).toBe(false);
    expect(traexScreenShowsNoPendingInput(quoted)).toBe(false);
  });

  it('does not treat pending text inside a draft as the footer cell', () => {
    const screen = pendingViewport({ composer: '❯ what does Context pending mean?' });
    expect(traexRestoredComposerReady(screen)).toBe(false);
    expect(traexComposerHoldsInput(screen, 'what does Context pending mean?')).toBe(true);
  });

  it.each([
    ['glued suffix', '  tape-model · Context pendingx · /tmp/w'],
    ['capitalized label', '  tape-model · Context Pending · /tmp/w'],
    ['missing cell separator', '  tape-model · Context pending extra'],
  ])('rejects the malformed pending cell (%s)', (_name, contextRow) => {
    expect(traexRestoredComposerReady(pendingViewport({ contextRow })), contextRow).toBe(false);
  });

  it('keeps pending out of the unanchored byte-stream ready arms and clear pattern', () => {
    expect(adapter.readyPattern!.test('Context pending')).toBe(false);
    expect(adapter.readyPatternStrong!.test('Context pending')).toBe(false);
    expect(adapter.staticBusyClearPattern!.test('Context pending')).toBe(false);
  });

  it('keeps the legacy queued next-turn row numeric-only', () => {
    expect(traexQueuedTypeAheadVisible('⠋ Any second now…\nQueued for next turn\nContext pending')).toBe(false);
    expect(traexQueuedTypeAheadVisible('⠋ Any second now…\nQueued for next turn\n  tape-model · Context pending')).toBe(false);
  });

  it('recognizes pending in the verified send-after-tool-call panel geometry', () => {
    const screen = [
      '◆ Working… (3s • esc to interrupt)',
      'Send after tool call · esc to interrupt and send · ↑ to edit',
      '❯ queued user text',
      '  continuation line',
      '',
      RULE,
      '❯ Explain this codebase',
      RULE,
      PENDING_BAR,
      FOOTER_HINT,
    ].join('\n');
    expect(traexCurrentActivityRows(screen)).toEqual(['◆ Working… (3s • esc to interrupt)']);
  });
});
