import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AskResult } from '../src/core/ask-types.js';
import { TerminalRenderer } from '../src/utils/terminal-renderer.js';
import { classifyStuckPage } from '../src/utils/stuck-detector.js';
import {
  isTraexQuestionConfirmPage,
  nextTraexQuestionStep,
  parseTraexQuestionPage,
  sanitizeTraexQuestionNote,
  traexQuestionAnswerFromAsk,
  traexQuestionAskQuestion,
  traexQuestionFlowVisible,
  traexQuestionSignature,
  traexQuestionState,
  traexQuestionStepAllowed,
  stepOpensInlineOther,
  type TraexQuestionPage,
} from '../src/utils/traex-question-page.js';

// Screens captured from a real traecli 0.214.1 (tmux capture-pane, plain and
// -e) driven into its AskUserQuestion page; see the fixture directory README.
const DIR = new URL('./fixtures/traex-question/', import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, DIR), 'utf8');
const page = (name: string): TraexQuestionPage => {
  const parsed = parseTraexQuestionPage(fixture(name));
  if (!parsed) throw new Error(`${name} did not parse`);
  return parsed;
};

const answered = (answers: string[], extra: Partial<Extract<AskResult, { kind: 'answered' }>> = {}): AskResult => ({
  kind: 'answered', answers: [answers], by: 'ou_x', comment: null, timedOut: false, ...extra,
});

describe('parseTraexQuestionPage on real traecli 0.214.1 screens', () => {
  it('reads a single-choice question, its options and TRAE\'s own "None of the above"', () => {
    for (const name of ['traex-0.214.1-single-160x50.txt', 'traex-0.214.1-single-160x50.ansi.txt']) {
      expect(page(name), name).toEqual({
        index: 1, total: 1, unanswered: 1,
        prompt: 'Which database should the new service use?',
        multiSelect: false,
        options: [
          { number: 1, label: 'PostgreSQL (Recommended)', description: 'Mature, strong consistency', other: false },
          { number: 2, label: 'MySQL', description: 'Widely deployed', other: false },
          { number: 3, label: 'SQLite', description: 'Embedded, zero ops', other: false },
          { number: 4, label: 'None of the above', description: 'Optionally, add details in notes (tab).', other: true },
        ],
        highlighted: 1,
        notesOpen: false,
        submitAll: false,
      });
    }
  });

  it('follows the pointer and the notes field', () => {
    expect(page('traex-0.214.1-single-highlight3-160x50.txt')).toMatchObject({ highlighted: 3, notesOpen: false });
    expect(page('traex-0.214.1-single-notes-empty-160x50.txt')).toMatchObject({ highlighted: 3, notesOpen: true, notesText: '' });
    // The reported bug's screen: a pasted Lark message sitting in the notes.
    for (const name of ['traex-0.214.1-single-notes-typed-160x50.txt', 'traex-0.214.1-single-notes-typed-160x50.ansi.txt']) {
      expect(page(name), name).toMatchObject({ notesOpen: true, notesText: '用第二个方案吧，另外帮我看下日志' });
    }
    // A short pane squeezes the notes row out between its rules.
    const hidden = page('traex-0.214.1-long-notes-hidden-80x24.txt');
    expect(hidden.notesOpen).toBe(true);
    expect(hidden).not.toHaveProperty('notesText');
  });

  it('reads multi-question batches, multiSelect ticks and the last question', () => {
    expect(page('traex-0.214.1-multi-q1-160x50.txt')).toMatchObject({ index: 1, total: 3, unanswered: 3, multiSelect: false, submitAll: false });
    for (const name of ['traex-0.214.1-multi-q2-multiselect-160x50.txt', 'traex-0.214.1-multi-q2-multiselect-160x50.ansi.txt']) {
      const q2 = page(name);
      expect(q2, name).toMatchObject({ index: 2, total: 3, multiSelect: true, highlighted: 3, prompt: 'Which features do you want to enable?' });
      expect(q2.options.map(o => [o.label, o.checked, o.other])).toEqual([
        ['Caching', true, false], ['Metrics', false, false], ['Tracing', true, false], ['Other', false, true],
      ]);
    }
    expect(page('traex-0.214.1-multi-q3-submit-all-160x50.txt')).toMatchObject({ index: 3, total: 3, submitAll: true });
    expect(page('traex-0.214.1-multiselect-other-notes-160x50.txt')).toMatchObject({
      multiSelect: true, highlighted: 4, notesOpen: true, notesText: '再加个审计日志',
    });
  });

  it('joins wrapped question text and descriptions and a wrapped footer (80x24)', () => {
    const narrow = page('traex-0.214.1-long-wrapped-80x24.txt');
    expect(narrow.prompt).toBe('The legacy billing tables still hold about 40 million rows and the new schema splits invoices from payments; how should we migrate the existing data before the cutover next week?');
    expect(narrow.options[0]).toEqual({
      number: 1, label: 'Online dual-write backfill (Recommended)', other: false,
      description: 'Write to both schemas, backfill history in batches, then switch reads once checksums match',
    });
    expect(narrow.options[3]).toMatchObject({ label: 'None of the above', other: true });
    expect(narrow).toMatchObject({ index: 1, total: 2, multiSelect: false });
  });

  it('holds on the worker\'s display snapshots too, but reads cards only from exact screens', async () => {
    // TerminalRenderer.rawSnapshot() collapses column spacing for display;
    // that is what the worker's cached screens hold.
    for (const name of ['traex-0.214.1-single-160x50.ansi.txt', 'traex-0.214.1-single-notes-typed-160x50.ansi.txt', 'traex-0.214.1-multi-q2-multiselect-160x50.ansi.txt']) {
      const renderer = new TerminalRenderer(160, 50);
      try {
        const rows = fixture(name).replace(/\n+$/, '').split('\n');
        await renderer.writeAndFlush('\x1b[2J\x1b[H' + rows.map((row, i) => `\x1b[${i + 1};1H${row}`).join(''));
        const display = renderer.rawSnapshot();
        expect(traexQuestionFlowVisible(display), name).toBe(true);
        // Labels and descriptions are no longer separable there...
        expect(parseTraexQuestionPage(display), name).toBeUndefined();
        // ...while the exact read keeps them (the bridge's PTY capture).
        expect(parseTraexQuestionPage(renderer.rawSnapshot({ preserveFormatting: true })), name)
          .toEqual(parseTraexQuestionPage(fixture(name.replace('.ansi.txt', '.txt'))));
      } finally {
        renderer.dispose();
      }
    }
    const confirm = new TerminalRenderer(160, 50);
    try {
      await confirm.writeAndFlush(fixture('traex-0.214.1-submit-confirm-160x50.txt').replace(/\n/g, '\r\n'));
      expect(traexQuestionFlowVisible(confirm.rawSnapshot())).toBe(true);
    } finally {
      confirm.dispose();
    }
  });

  it('recognises the "Submit with unanswered questions?" confirmation separately', () => {
    const confirm = fixture('traex-0.214.1-submit-confirm-160x50.txt');
    expect(parseTraexQuestionPage(confirm)).toBeUndefined();
    expect(isTraexQuestionConfirmPage(confirm)).toBe(true);
    expect(traexQuestionFlowVisible(confirm)).toBe(true);
  });

  it('does not take other screens for the question page', () => {
    // The answered summary in history above a normal composer, an interrupted turn.
    for (const name of ['traex-0.214.1-answered-composer-160x50.txt', 'traex-0.214.1-interrupted-composer-160x50.txt']) {
      expect(traexQuestionFlowVisible(fixture(name)), name).toBe(false);
    }
    // Every recorded blocking page of the Codex family (hook review, migration, session lock).
    const stuckDir = new URL('./fixtures/stuck-pages/', import.meta.url);
    const stuckPages = readdirSync(stuckDir).filter(name => name.endsWith('.txt'));
    expect(stuckPages.length).toBeGreaterThan(0);
    for (const name of stuckPages) {
      expect(traexQuestionFlowVisible(readFileSync(new URL(name, stuckDir), 'utf8')), name).toBe(false);
    }
    // ...and the question page is none of those pages either.
    expect(classifyStuckPage(fixture('traex-0.214.1-single-160x50.txt'))).toBeUndefined();
  });

  it('needs the page at the bottom of the screen: quoted or scrolled-up copies do not count', () => {
    const screen = fixture('traex-0.214.1-single-160x50.txt').trimEnd();
    expect(parseTraexQuestionPage(`${screen}\n\n❯ \n  gpt · /tmp/repo · Context 99% left`)).toBeUndefined();
    // The same rows quoted inside an answer (indented one level deeper).
    const quoted = screen.split('\n').map(row => `  ${row}`).join('\n');
    expect(parseTraexQuestionPage(quoted)).toBeUndefined();
    // A footer TRAE never draws (an unknown hint) fails closed to "no page".
    expect(parseTraexQuestionPage(screen.replace('esc interrupt', 'esc cancel'))).toBeUndefined();
    // The options must end with TRAE's own row — for holding input too.
    expect(parseTraexQuestionPage(screen.replace('None of the above', 'None of these'))).toBeUndefined();
    expect(traexQuestionFlowVisible(screen.replace('None of the above', 'None of these'))).toBe(false);
    expect(traexQuestionFlowVisible(screen.replace('Question 1/1 (1 unanswered)', 'Questions'))).toBe(false);
    expect(traexQuestionFlowVisible(screen.replace('esc interrupt', 'esc cancel'))).toBe(false);
  });

  it('fails closed on a page one detail away from what TRAE draws', () => {
    // Each look-alike is a real capture with a single edit TRAE never makes.
    // The card reads its options and the answer's keys from this parse, so
    // anything off in the layout must read as "no page", never as a guess.
    const single = fixture('traex-0.214.1-single-160x50.txt');
    const notes = fixture('traex-0.214.1-single-notes-typed-160x50.txt');
    const multi = fixture('traex-0.214.1-multi-q2-multiselect-160x50.txt');
    expect(parseTraexQuestionPage(single)).toBeDefined();
    expect(parseTraexQuestionPage(notes)).toBeDefined();
    expect(parseTraexQuestionPage(multi)).toBeDefined();
    const lookAlikes: Array<[string, string]> = [
      ['two pointers', single.replace('    2. MySQL', '  ❯ 2. MySQL')],
      ['options out of sequence', single.replace('    2. MySQL ', '    5. MySQL ')],
      ['a row between the options and the footer', single.replace('\n\n  tab add notes', '\n  see the notes below\n\n  tab add notes')],
      ['an open notes field without its upper rule', notes.replace(/\n {2}─+\n {2}❯ 用第二个方案吧/, '\n  ❯ 用第二个方案吧')],
      ['a question number past the batch size', single.replace('Question 1/1 (1 unanswered)', 'Question 3/1 (1 unanswered)')],
      ['a footer offering both submits', single.replace('enter submit answer', 'enter submit answer  |  enter submit all')],
      ['checkboxes without the toggle hint', multi.replace('space toggle  |  ', '')],
      ['the toggle hint without checkboxes', single.replace('  tab add notes', '  space toggle  |  tab add notes')],
    ];
    for (const [what, screen] of lookAlikes) {
      expect(screen, what).not.toBe(single);
      expect(parseTraexQuestionPage(screen), what).toBeUndefined();
    }
    // Holding input keys on the chrome only, but that chrome still has to be
    // TRAE's: numbered in sequence, ending with its own described row.
    expect(traexQuestionFlowVisible(single.replace('    2. MySQL ', '    5. MySQL '))).toBe(false);
    expect(traexQuestionFlowVisible(single.replace('Optionally, add details in notes (tab).', 'Pick this one if unsure.'))).toBe(false);
  });

  it('keeps the question identity across pointer, ticks and notes, and changes it per question', () => {
    const base = traexQuestionSignature(page('traex-0.214.1-single-160x50.txt'));
    for (const name of ['traex-0.214.1-single-highlight3-160x50.txt', 'traex-0.214.1-single-notes-empty-160x50.txt', 'traex-0.214.1-single-notes-typed-160x50.txt']) {
      expect(traexQuestionSignature(page(name)), name).toBe(base);
    }
    expect(traexQuestionState(page('traex-0.214.1-single-highlight3-160x50.txt'))).not.toBe(traexQuestionState(page('traex-0.214.1-single-160x50.txt')));
    expect(traexQuestionSignature(page('traex-0.214.1-multi-q1-160x50.txt'))).not.toBe(base);
  });
});

describe('question card ↔ page', () => {
  it('offers the real options with their descriptions; TRAE\'s own row becomes the custom answer', () => {
    expect(traexQuestionAskQuestion(page('traex-0.214.1-single-160x50.txt'))).toEqual({
      prompt: 'Which database should the new service use?',
      multiSelect: false,
      options: [
        { key: '1', label: 'PostgreSQL (Recommended)', description: 'Mature, strong consistency' },
        { key: '2', label: 'MySQL', description: 'Widely deployed' },
        { key: '3', label: 'SQLite', description: 'Embedded, zero ops' },
      ],
    });
    expect(traexQuestionAskQuestion(page('traex-0.214.1-multi-q2-multiselect-160x50.txt'))).toMatchObject({
      prompt: '(2/3) Which features do you want to enable?', multiSelect: true,
    });
  });

  it('maps a card result to option numbers or a custom note', () => {
    const single = page('traex-0.214.1-single-160x50.txt');
    expect(traexQuestionAnswerFromAsk(single, answered(['2']))).toEqual({ kind: 'options', numbers: [2] });
    expect(traexQuestionAnswerFromAsk(single, answered([], { customAnswers: ['  用 TiDB  '] }))).toEqual({ kind: 'custom', text: '用 TiDB' });
    // A plain reply in the thread settles the card as `comment`.
    expect(traexQuestionAnswerFromAsk(single, answered([], { comment: '都不要，先别建库' }))).toEqual({ kind: 'custom', text: '都不要，先别建库' });
    // TRAE's own row is never a card option, nor is an unknown key.
    expect(typeof traexQuestionAnswerFromAsk(single, answered(['4']))).toBe('string');
    expect(typeof traexQuestionAnswerFromAsk(single, answered(['1', '2']))).toBe('string');
    expect(typeof traexQuestionAnswerFromAsk(single, { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true })).toBe('string');
    const multi = page('traex-0.214.1-multi-q2-multiselect-160x50.txt');
    expect(traexQuestionAnswerFromAsk(multi, answered(['3', '1']))).toEqual({ kind: 'options', numbers: [1, 3] });
  });

  it('folds a custom answer into one safe line for the notes field', () => {
    expect(sanitizeTraexQuestionNote('a\r\nb\nc')).toBe('a b c');
    // An ESC would end the bracketed paste early and turn the rest into keys.
    expect(sanitizeTraexQuestionNote('x\x1b[201~\x1b[A\ry')).toBe('x[201~[A y');
    expect(sanitizeTraexQuestionNote('z'.repeat(1500))).toHaveLength(1000);
  });
});

describe('entering an answer one verified input at a time', () => {
  it('picks a single-choice option with its digit (select + submit)', () => {
    expect(nextTraexQuestionStep(page('traex-0.214.1-single-160x50.txt'), { kind: 'options', numbers: [2] }))
      .toEqual({ kind: 'key', key: '2', final: true });
    // With the notes field focused a digit would become note text: refuse.
    expect(nextTraexQuestionStep(page('traex-0.214.1-single-notes-typed-160x50.txt'), { kind: 'options', numbers: [2] }).kind).toBe('fail');
  });

  it('ticks exactly the chosen boxes, then submits', () => {
    const q2 = page('traex-0.214.1-multi-q2-multiselect-160x50.txt'); // Caching ✓, Tracing ✓
    expect(nextTraexQuestionStep(q2, { kind: 'options', numbers: [1, 3] })).toEqual({ kind: 'key', key: 'Enter', final: true });
    expect(nextTraexQuestionStep(q2, { kind: 'options', numbers: [2] })).toEqual({ kind: 'key', key: '1', final: false });
    expect(nextTraexQuestionStep(q2, { kind: 'options', numbers: [1, 2, 3] })).toEqual({ kind: 'key', key: '2', final: false });
  });

  it('writes a custom answer as a note on TRAE\'s own row: move, Tab, paste, Enter', () => {
    const answer = { kind: 'custom' as const, text: '用第二个方案吧，另外帮我看下日志' };
    // Pointer on 1 of 4: Up wraps to the last row.
    expect(nextTraexQuestionStep(page('traex-0.214.1-single-160x50.txt'), answer)).toEqual({ kind: 'key', key: 'Up', final: false });
    // Pointer on 3: Down.
    expect(nextTraexQuestionStep(page('traex-0.214.1-single-highlight3-160x50.txt'), answer)).toEqual({ kind: 'key', key: 'Down', final: false });
    // Notes open, but on another row (3): someone else's notes — refuse.
    expect(nextTraexQuestionStep(page('traex-0.214.1-single-notes-empty-160x50.txt'), answer).kind).toBe('fail');
    const onOther = page('traex-0.214.1-multiselect-other-notes-160x50.txt'); // multiSelect, Other ✓ with notes
    expect(nextTraexQuestionStep(onOther, { kind: 'custom', text: '再加个审计日志' })).toEqual({ kind: 'key', key: 'Enter', final: true });
    expect(nextTraexQuestionStep(onOther, { kind: 'custom', text: '别的' }).kind).toBe('fail');
    expect(nextTraexQuestionStep({ ...onOther, notesText: '' }, { kind: 'custom', text: '别的' })).toEqual({ kind: 'paste', text: '别的' });
    // A notes row that cannot be seen cannot be verified.
    expect(nextTraexQuestionStep(page('traex-0.214.1-long-notes-hidden-80x24.txt'), answer).kind).toBe('fail');
  });

  it('enters an option with a card note into TRAE\'s own notes for that option: move (never the digit), Tab, paste, Enter', () => {
    // TRAE then answers ["SQLite", "user_note: …"] (traex-0.214.1-answered-composer).
    const note = '用第二个方案吧，另外帮我看下日志';
    const answer = { kind: 'options' as const, numbers: [3], note };
    expect(traexQuestionAnswerFromAsk(page('traex-0.214.1-single-160x50.txt'), answered(['3'], { notes: [`  ${note}\n `] })))
      .toEqual(answer);
    // Pointer on 1: move to 3 (a digit would submit without the note).
    expect(nextTraexQuestionStep(page('traex-0.214.1-single-160x50.txt'), answer)).toEqual({ kind: 'key', key: 'Down', final: false });
    expect(nextTraexQuestionStep(page('traex-0.214.1-single-highlight3-160x50.txt'), answer)).toEqual({ kind: 'key', key: 'Tab', final: false });
    expect(nextTraexQuestionStep(page('traex-0.214.1-single-notes-empty-160x50.txt'), answer)).toEqual({ kind: 'paste', text: note });
    expect(nextTraexQuestionStep(page('traex-0.214.1-single-notes-typed-160x50.txt'), answer)).toEqual({ kind: 'key', key: 'Enter', final: true });
    // Notes open on option 3 do not belong to an answer for option 2; other text is never overwritten.
    expect(nextTraexQuestionStep(page('traex-0.214.1-single-notes-empty-160x50.txt'), { ...answer, numbers: [2] }).kind).toBe('fail');
    expect(nextTraexQuestionStep(page('traex-0.214.1-single-notes-typed-160x50.txt'), { ...answer, note: '别的' }).kind).toBe('fail');
    // Multi choice: tick exactly the chosen boxes first, then open the notes.
    const q2 = page('traex-0.214.1-multi-q2-multiselect-160x50.txt'); // Caching ✓, Tracing ✓
    expect(nextTraexQuestionStep(q2, { kind: 'options', numbers: [1, 3], note })).toEqual({ kind: 'key', key: 'Tab', final: false });
    expect(nextTraexQuestionStep(q2, { kind: 'options', numbers: [2], note })).toEqual({ kind: 'key', key: '1', final: false });
  });

  it('多选备注框已打开时仍复核勾选，不把页面上的其它选项随备注提交', () => {
    const q2 = page('traex-0.214.1-multi-q2-multiselect-160x50.txt'); // Caching ✓, Tracing ✓
    const note = '只提交 B 的备注';
    const answer = { kind: 'options' as const, numbers: [2], note };
    const notesOpen = { ...q2, notesOpen: true, notesText: '' };
    const mismatch = { kind: 'fail' as const, reason: 'the selected options do not match the answer' };
    expect(nextTraexQuestionStep(notesOpen, answer)).toEqual(mismatch);
    expect(nextTraexQuestionStep({ ...notesOpen, notesText: note }, answer)).toEqual(mismatch);
    // Without the notes field focused the bridge can still correct the checks with a digit.
    expect(nextTraexQuestionStep(q2, answer)).toEqual({ kind: 'key', key: '1', final: false });

    const options = q2.options.map(option => ({ ...option, checked: option.number === 2 }));
    const matching = { ...notesOpen, options };
    expect(nextTraexQuestionStep(matching, answer)).toEqual({ kind: 'paste', text: note });
    expect(nextTraexQuestionStep({ ...matching, notesText: note }, answer)).toEqual({ kind: 'key', key: 'Enter', final: true });
  });

  it('allows only page-local inputs, and digits/arrows only while the options have focus', () => {
    const single = page('traex-0.214.1-single-160x50.txt');
    const notes = page('traex-0.214.1-single-notes-empty-160x50.txt');
    const key = (k: string) => ({ kind: 'key' as const, key: k, final: false });
    expect(['1', '4', 'Up', 'Down', 'Tab', 'Enter'].every(k => traexQuestionStepAllowed(single, key(k)))).toBe(true);
    expect(['5', '0', 'Escape', 'Left', 'a', '12'].some(k => traexQuestionStepAllowed(single, key(k)))).toBe(false);
    expect(traexQuestionStepAllowed(single, { kind: 'paste', text: 'x' })).toBe(false);
    expect(['1', 'Up', 'Tab'].some(k => traexQuestionStepAllowed(notes, key(k)))).toBe(false);
    expect(traexQuestionStepAllowed(notes, { kind: 'paste', text: 'x' })).toBe(true);
    expect(traexQuestionStepAllowed(notes, { kind: 'paste', text: 'x\x1by' })).toBe(false);
    expect(traexQuestionStepAllowed(page('traex-0.214.1-single-notes-typed-160x50.txt'), { kind: 'paste', text: 'x' })).toBe(false);
  });
});

describe('parseTraexQuestionPage on real traecli 0.219.0 screens (issue #5253)', () => {
  it('parses the verbatim issue sample: single-choice "Other" + "type to answer" footer', () => {
    const p = page('traex-0.219.0-issue-5253-sample.txt');
    expect(p).toMatchObject({
      index: 1, total: 1, unanswered: 1,
      prompt: 'Choose validity period for the operation?',
      multiSelect: false, highlighted: 1, notesOpen: false, submitAll: false,
    });
    expect(p.options).toEqual([
      { number: 1, label: '1 day (Recommended)', description: 'Short-lived validity', other: false },
      { number: 2, label: '3 days', description: 'Multi-round testing', other: false },
      { number: 3, label: 'Other', description: 'Type your answer.', other: true },
    ]);
    expect(traexQuestionFlowVisible(fixture('traex-0.219.0-issue-5253-sample.txt'))).toBe(true);
    expect(classifyStuckPage(fixture('traex-0.219.0-issue-5253-sample.txt'))).toBeUndefined();
  });

  it('reads the live single / multi / batch / notes / narrow captures', () => {
    expect(page('traex-0.219.0-single-160x50.txt')).toMatchObject({
      prompt: 'Choose validity period for the operation?', multiSelect: false, highlighted: 1,
      options: [
        { number: 1, label: '1 day', description: 'Short-lived validity', other: false },
        { number: 2, label: '3 days', description: 'Multi-round testing', other: false },
        { number: 3, label: 'Other', description: 'Type your answer.', other: true },
      ],
    });
    const multi = page('traex-0.219.0-multiselect-160x50.txt');
    expect(multi).toMatchObject({ multiSelect: true, highlighted: 1 });
    expect(multi.options.map(o => [o.label, o.checked, o.other])).toEqual([
      ['Caching', false, false], ['Metrics', false, false], ['Tracing', false, false], ['Other', false, true],
    ]);
    expect(page('traex-0.219.0-batch-q2-submit-all-160x50.txt')).toMatchObject({
      index: 2, total: 2, unanswered: 1, submitAll: true,
      prompt: 'Choose a cache?',
    });
    // The classic Tab notes field still exists in 0.219; only the footer gained
    // `type to answer` ahead of the clear-notes hint.
    const notes = page('traex-0.219.0-notes-open-160x50.txt');
    expect(notes).toMatchObject({ notesOpen: true, notesText: '', highlighted: 1 });
    expect(notes.otherInline).toBeUndefined();
    // 80x24: the longer multi footer wraps to two rows and still parses.
    const narrow = page('traex-0.219.0-narrow-multi-80x24.txt');
    expect(narrow).toMatchObject({ multiSelect: true, index: 1, total: 1 });
    expect(narrow.options.map(o => o.label)).toEqual(['us-east-1', 'eu-west-1', 'ap-southeast-1', 'Other']);
  });

  it('reads the inline Other editor (empty placeholder and typed value), including wrapped lines', () => {
    const empty = page('traex-0.219.0-single-other-inline-160x50.txt');
    expect(empty).toMatchObject({
      highlighted: 3, notesOpen: true, notesText: '', otherInline: true,
    });
    expect(empty.options.at(-1)).toMatchObject({ label: 'Other', description: 'Type your answer.', other: true });
    const typed = page('traex-0.219.0-single-other-typed-160x50.txt');
    expect(typed).toMatchObject({ notesOpen: true, notesText: '7 days (custom)', otherInline: true });
    const multiEmpty = page('traex-0.219.0-multiselect-other-inline-160x50.txt');
    expect(multiEmpty).toMatchObject({ multiSelect: true, highlighted: 4, notesText: '', otherInline: true });
    // A long custom value wraps under the text start at 80 columns; the joined
    // value must still be verifiable against the card answer.
    const wrapped = page('traex-0.219.0-narrow-other-typed-80x24.txt');
    expect(wrapped.notesText).toBe('this is a fairly long custom answer that wraps across rows in the narrow pane');
  });

  it('normalises the upstream alternate notes placeholder to an empty field', () => {
    // traecli 0.219 also draws "Select an option to add notes" (codex
    // notes_placeholder with no selected index); it is chrome, not user text.
    const notes = fixture('traex-0.219.0-notes-open-160x50.txt');
    const alt = notes.replace('❯ Add notes', '❯ Select an option to add notes');
    expect(parseTraexQuestionPage(alt)).toMatchObject({ notesOpen: true, notesText: '' });
    // A genuine note that happens to contain the words is still kept.
    const real = notes.replace('❯ Add notes', '❯ Select an option to add notes please');
    expect(parseTraexQuestionPage(real)?.notesText).toBe('Select an option to add notes please');
  });

  it('keeps the card signature stable across closed / inline-empty / typed Other states', () => {
    const closed = page('traex-0.219.0-single-160x50.txt');
    const inline = page('traex-0.219.0-single-other-inline-160x50.txt');
    const typed = page('traex-0.219.0-single-other-typed-160x50.txt');
    expect(traexQuestionSignature(inline)).toBe(traexQuestionSignature(closed));
    expect(traexQuestionSignature(typed)).toBe(traexQuestionSignature(closed));
    // Pointer / focus / text are still distinct states for the settle check.
    expect(traexQuestionState(inline)).not.toBe(traexQuestionState(closed));
    expect(traexQuestionState(typed)).not.toBe(traexQuestionState(inline));
    const multiClosed = page('traex-0.219.0-multiselect-160x50.txt');
    const multiInline = page('traex-0.219.0-multiselect-other-inline-160x50.txt');
    expect(traexQuestionSignature(multiInline)).toBe(traexQuestionSignature(multiClosed));
  });

  it('enters a 0.219 custom answer by moving to Other, pasting directly, then Enter — never Tab', () => {
    const answer = { kind: 'custom' as const, text: '7 days (custom)' };
    // Pointer on 1 of 3: Up wraps straight into the inline editor (real probe).
    expect(nextTraexQuestionStep(page('traex-0.219.0-single-160x50.txt'), answer))
      .toEqual({ kind: 'key', key: 'Up', final: false });
    // The inline editor is already open (reached by this answer's Up): paste,
    // no Tab to open a notes box. Ownership context marks the empty placeholder
    // as native rather than a human typing the same words.
    expect(nextTraexQuestionStep(page('traex-0.219.0-single-other-inline-160x50.txt'), answer, { inlineOwned: true }))
      .toEqual({ kind: 'paste', text: '7 days (custom)' });
    // A pre-existing inline whose normalized-empty value is ambiguous must not
    // be pasted into without ownership proof.
    expect(nextTraexQuestionStep(page('traex-0.219.0-single-other-inline-160x50.txt'), answer).kind)
      .toBe('fail');
    expect(nextTraexQuestionStep(page('traex-0.219.0-single-other-typed-160x50.txt'), answer))
      .toEqual({ kind: 'key', key: 'Enter', final: true });
    // A field holding other text is never overwritten.
    expect(nextTraexQuestionStep(page('traex-0.219.0-single-other-typed-160x50.txt'),
      { kind: 'custom', text: 'something else' }).kind).toBe('fail');
    // Wrapped text still matches after whitespace folding.
    const wrapped = page('traex-0.219.0-narrow-other-typed-80x24.txt');
    expect(nextTraexQuestionStep(wrapped, { kind: 'custom', text: wrapped.notesText! }))
      .toEqual({ kind: 'key', key: 'Enter', final: true });
  });

  it('drives multi-select custom answers with the Other digit first, then paste', () => {
    const answer = { kind: 'custom' as const, text: 'Audit log' };
    const closed = page('traex-0.219.0-multiselect-160x50.txt');
    expect(nextTraexQuestionStep(closed, answer)).toEqual({ kind: 'key', key: '4', final: false });
    expect(nextTraexQuestionStep(page('traex-0.219.0-multiselect-other-inline-160x50.txt'), answer, { inlineOwned: true }))
      .toEqual({ kind: 'paste', text: 'Audit log' });
    // Without ownership the normalized-empty inline is ambiguous: fail, no paste.
    expect(nextTraexQuestionStep(page('traex-0.219.0-multiselect-other-inline-160x50.txt'), answer).kind)
      .toBe('fail');
    // A plain option is still picked with its digit (select + submit on single).
    expect(nextTraexQuestionStep(page('traex-0.219.0-single-160x50.txt'), { kind: 'options', numbers: [2] }))
      .toEqual({ kind: 'key', key: '2', final: true });
  });

  it('does not submit stray ticks with a custom answer when the inline Other is open', () => {
    // Caching ticked and the empty inline editor open. Whether the normalized
    // empty is the native placeholder or a human typed the placeholder words is
    // indistinguishable in a plain capture, so the bridge must prove it opened
    // the editor itself before any destructive Tab recovery.
    const inline = fixture('traex-0.219.0-multiselect-other-inline-160x50.txt')
      .replace('[ ] 1. Caching', '[✓] 1. Caching');
    const overlap = parseTraexQuestionPage(inline)!;
    expect(overlap).toMatchObject({ otherInline: true, notesOpen: true });
    const custom = { kind: 'custom' as const, text: 'Audit log' };
    // Pre-existing inline (no ownership context): fail closed, never Tab-clear.
    expect(nextTraexQuestionStep(overlap, custom).kind).toBe('fail');
    // This answer navigated into the editor (bridge-owned): Tab exits the empty
    // editor first so the closed-form reconcile can untick the option.
    expect(nextTraexQuestionStep(overlap, custom, { inlineOwned: true }))
      .toEqual({ kind: 'key', key: 'Tab', final: false });
    expect(traexQuestionStepAllowed(overlap, { kind: 'key', key: 'Tab', final: false })).toBe(true);
    // Back on the closed Other row with Caching still ticked: untick it.
    const dClosed = parseTraexQuestionPage(
      fixture('traex-0.219.0-multiselect-160x50.txt')
        .replace('  ❯ [ ] 1. Caching', '    [✓] 1. Caching')
        .replace('    [ ] 4. Other', '  ❯ [ ] 4. Other'),
    )!;
    expect(dClosed).toMatchObject({ notesOpen: false, highlighted: 4 });
    expect(nextTraexQuestionStep(dClosed, custom)).toEqual({ kind: 'key', key: '1', final: false });
  });

  it('fails closed for an option-plus-note while the inline Other editor is open', () => {
    const inline = fixture('traex-0.219.0-multiselect-other-inline-160x50.txt')
      .replace('[ ] 1. Caching', '[✓] 1. Caching');
    const overlap = parseTraexQuestionPage(inline)!;
    const answer = { kind: 'options' as const, numbers: [1], note: 'only cache' };
    // The inline Other field is not the option's note box and Tab would just
    // toggle the editor; never paste the note into it (would submit a second
    // Other answer).
    expect(nextTraexQuestionStep(overlap, answer).kind).toBe('fail');
    // The normal closed-form multi flow still opens the classic notes with Tab
    // once the ticks already match the wanted option.
    const dClosed = parseTraexQuestionPage(
      fixture('traex-0.219.0-multiselect-160x50.txt')
        .replace('  ❯ [ ] 1. Caching', '    [✓] 1. Caching')
        .replace('    [ ] 4. Other', '  ❯ [ ] 4. Other'),
    )!;
    expect(nextTraexQuestionStep(dClosed, answer)).toEqual({ kind: 'key', key: 'Tab', final: false });
  });

  it('attributes a closed->inline transition only to a key targeting Other', () => {
    // 4 options (3 real + Other). Closed multi page with pointer on option 1.
    const closed = page('traex-0.219.0-multiselect-160x50.txt');
    expect(closed.options).toHaveLength(4);
    const at = (highlighted: number): TraexQuestionPage => ({ ...closed, highlighted });
    // The Other digit, the wrap Up from row 1, the Down from row 3, and Tab on
    // the focused Other row open the inline editor.
    expect(stepOpensInlineOther({ kind: 'key', key: '4', final: false }, at(1))).toBe(true);
    expect(stepOpensInlineOther({ kind: 'key', key: 'Up', final: false }, at(1))).toBe(true);
    expect(stepOpensInlineOther({ kind: 'key', key: 'Down', final: false }, at(3))).toBe(true);
    expect(stepOpensInlineOther({ kind: 'key', key: 'Tab', final: false }, at(4))).toBe(true);
    // Unrelated option digits / arrows do not target Other (a human opening
    // inline right after them must stay unowned).
    expect(stepOpensInlineOther({ kind: 'key', key: '1', final: false }, at(1))).toBe(false);
    expect(stepOpensInlineOther({ kind: 'key', key: '2', final: false }, at(1))).toBe(false);
    expect(stepOpensInlineOther({ kind: 'key', key: 'Down', final: false }, at(1))).toBe(false);
    expect(stepOpensInlineOther({ kind: 'key', key: 'Tab', final: false }, at(1))).toBe(false);
    expect(stepOpensInlineOther({ kind: 'paste', text: 'x' }, at(4))).toBe(false);
  });

  it('maps card results and refuses the inline placeholder as a custom answer', () => {
    const single = page('traex-0.219.0-single-160x50.txt');
    expect(traexQuestionAnswerFromAsk(single, answered(['2']))).toEqual({ kind: 'options', numbers: [2] });
    expect(traexQuestionAnswerFromAsk(single, answered([], { customAnswers: ['7 days'] })))
      .toEqual({ kind: 'custom', text: '7 days' });
    expect(typeof traexQuestionAnswerFromAsk(single, answered([], { customAnswers: ['Type your answer'] })))
      .toBe('string');
    // The "(optional)" placeholder variant the inline parser normalizes to an
    // empty field must be refused at mapping time too, not after a paste.
    expect(typeof traexQuestionAnswerFromAsk(single, answered([], { customAnswers: ['Type your answer (optional)'] })))
      .toBe('string');
    // A real answer that merely starts like the placeholder is still accepted.
    expect(traexQuestionAnswerFromAsk(single, answered([], { customAnswers: ['Type your answer please'] })))
      .toEqual({ kind: 'custom', text: 'Type your answer please' });
  });

  it('holds input on normalized display snapshots but reads cards only from exact screens', async () => {
    for (const name of ['traex-0.219.0-single-160x50.txt', 'traex-0.219.0-single-other-inline-160x50.txt',
      'traex-0.219.0-multiselect-160x50.txt', 'traex-0.219.0-narrow-multi-80x24.txt']) {
      const renderer = new TerminalRenderer(160, 50);
      try {
        const rows = fixture(name).replace(/\n+$/, '').split('\n');
        await renderer.writeAndFlush('\x1b[2J\x1b[H' + rows.map((row, i) => `\x1b[${i + 1};1H${row}`).join(''));
        const display = renderer.rawSnapshot();
        expect(traexQuestionFlowVisible(display), `${name} display`).toBe(true);
        expect(parseTraexQuestionPage(display), `${name} display`).toBeUndefined();
        expect(parseTraexQuestionPage(renderer.rawSnapshot({ preserveFormatting: true })), `${name} exact`)
          .toBeDefined();
      } finally {
        renderer.dispose();
      }
    }
  });

  it('fails closed on 0.219 pages one detail away from the real layout', () => {
    const single = fixture('traex-0.219.0-single-160x50.txt');
    const inline = fixture('traex-0.219.0-single-other-inline-160x50.txt');
    expect(parseTraexQuestionPage(single)).toBeDefined();
    expect(parseTraexQuestionPage(inline)).toBeDefined();
    // Strict card parsing rejects every mutation. `flow` is the looser input
    // hold: chrome that no real TRAE layout draws may still be held (safe),
    // but a broken footer/description must not be recognised at all.
    const strictOnly: Array<[string, string]> = [
      ['the inline footer on the closed row form',
        single.replace('enter submit answer', 'tab or esc clear answer  |  enter submit answer')],
      ['an inline editor whose pointer is not on Other',
        // Move the pointer to option 1 while the footer still says "clear
        // answer": highlighted=1 must hit the explicit pointer-on-Other guard
        // rather than the generic "no pointer" rejection.
        inline.replace('    1. 1 day', '  ❯ 1. 1 day')
          .replace('  ❯ 3. Type your answer', '    3. Type your answer')],
    ];
    for (const [what, screen] of strictOnly) {
      expect(parseTraexQuestionPage(screen), what).toBeUndefined();
    }
    const unrecognised: Array<[string, string]> = [
      ['an unknown new footer hint', single.replace('type to answer', 'type here')],
      ['an Other row with an unrelated description', single.replace('Type your answer.', 'Pick something else.')],
    ];
    for (const [what, screen] of unrecognised) {
      expect(parseTraexQuestionPage(screen), what).toBeUndefined();
      expect(traexQuestionFlowVisible(screen), what).toBe(false);
    }
  });
});
