import { describe, expect, it } from 'vitest';
import { openCode2ComposerHasDraft } from '../src/adapters/cli/opencode2.js';

// Composer geometry captured from real OpenCode 2.5.1 (tmux capture-pane):
// an empty ┃ row, the content row, another empty ┃ row, the model row, then
// the ╹▀ bottom edge. The placeholder carries a rotating quoted example.
function composer(
  content: string,
  edge: string = '                       ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
  agent = 'Build · Muse Ember 1.1 Free OpenCode',
): string {
  return [
    'other transcript line',
    '                       ┃',
    `                       ┃  ${content}`,
    '                       ┃',
    `                       ┃  ${agent}`,
    edge,
    '                       /path  shift+tab agents  ctrl+p commands',
  ].join('\n');
}

// Transparent themes (e.g. built-in lucent-orng, promptBg.a === 0) render the
// ╹/▀ bottom border as spaces, per the OpenCode 2.5.1 prompt component.
const TRANSPARENT_EDGE = '                                                                      ';

describe('openCode2ComposerHasDraft', () => {
  it.each([
    ['quoted example', 'Ask anything… "Fix broken tests"'],
    ['truncated quoted example (narrow width)', 'Ask anything… "Fix a TODO in the codebase'],
    ['bare prefix (very narrow width)', 'Ask anything…'],
  ])('treats the empty-composer placeholder as no draft: %s', (_label, text) => {
    expect(openCode2ComposerHasDraft(composer(text))).toBe(false);
  });

  it.each([
    ['ordinary text', 'manual draft'],
    ['prefix followed by real text', 'Ask anything… please review this'],
    ['prefix followed by another sentence', 'Ask anything… please fix the typo'],
  ])('detects a human draft even when it starts with the placeholder prefix: %s', (_label, text) => {
    expect(openCode2ComposerHasDraft(composer(text))).toBe(true);
  });

  it('returns false without the bottom edge or the expected empty row', () => {
    expect(openCode2ComposerHasDraft('┃  Ask anything… "x"\n┃\nno edge here')).toBe(false);
    expect(openCode2ComposerHasDraft('')).toBe(false);
  });

  it('detects drafts on transparent themes whose bottom edge is rendered as spaces', () => {
    expect(openCode2ComposerHasDraft(composer('manual draft', TRANSPARENT_EDGE))).toBe(true);
    expect(openCode2ComposerHasDraft(composer('Ask anything… please review this', TRANSPARENT_EDGE))).toBe(true);
  });

  it('still treats the placeholder as empty on transparent themes', () => {
    expect(openCode2ComposerHasDraft(composer('Ask anything… "Fix broken tests"', TRANSPARENT_EDGE))).toBe(false);
    expect(openCode2ComposerHasDraft(composer('Ask anything…', TRANSPARENT_EDGE))).toBe(false);
  });

  it.each(['Build', 'Plan', 'Shell', 'Review', 'Custom agent'])('anchors the transparent composer without hardcoding the agent name %s', agent => {
    expect(openCode2ComposerHasDraft(composer('review this change', TRANSPARENT_EDGE, `${agent} · some model`))).toBe(true);
    expect(openCode2ComposerHasDraft(composer('Ask anything… "Fix broken tests"', TRANSPARENT_EDGE, `${agent} · some model`))).toBe(false);
  });

  it('detects real text appended after a closed quoted example', () => {
    const draft = 'Ask anything… "Fix broken tests" please review this';
    expect(openCode2ComposerHasDraft(composer(draft))).toBe(true);
    expect(openCode2ComposerHasDraft(composer(draft, TRANSPARENT_EDGE))).toBe(true);
  });

  it('only exempts an unclosed quote as a truncated placeholder at the right edge', () => {
    const unclosed = 'Ask anything… "please review this';
    const wide = composer(unclosed, TRANSPARENT_EDGE, 'Plan · m');
    // Wide pane: the short line is far from the right edge → real draft.
    expect(openCode2ComposerHasDraft(wide, 120)).toBe(true);
    // No width evidence → fail closed as a draft.
    expect(openCode2ComposerHasDraft(wide)).toBe(true);
    // Narrow pane where the unclosed line reaches the right edge → clipped placeholder.
    const narrowLine = '                       ┃  Ask anything… "Fix a TODO in the codebase';
    const narrowWidth = [...narrowLine].length;
    const narrow = [
      '                       ┃',
      narrowLine,
      '                       ┃',
      '                       ┃  Build · m',
      ' '.repeat(narrowWidth),
      'ctrl+p commands',
    ].join('\n');
    expect(openCode2ComposerHasDraft(narrow, narrowWidth)).toBe(false);
  });
});
