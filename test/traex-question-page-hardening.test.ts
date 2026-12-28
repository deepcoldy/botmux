import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AskResult } from '../src/core/ask-types.js';
import {
  TRAEX_QUESTION_CUSTOM_MAX_LENGTH,
  nextTraexQuestionStep,
  parseTraexQuestionPage,
  sanitizeTraexQuestionNote,
  stepOpensInlineOther,
  traexPendingAsyncQuestionCount,
  traexQuestionAnswerFromAsk,
  traexQuestionFlowVisible,
  traexQuestionState,
  traexQuestionStepAllowed,
  type TraexQuestionPage,
} from '../src/utils/traex-question-page.js';

const DIR = new URL('./fixtures/traex-question/', import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, DIR), 'utf8');
const parseFixture = (name: string): TraexQuestionPage => {
  const parsed = parseTraexQuestionPage(fixture(name));
  if (!parsed) throw new Error(`${name} did not parse`);
  return parsed;
};

const answered = (
  answers: string[],
  extra: Partial<Extract<AskResult, { kind: 'answered' }>> = {},
): AskResult => ({
  kind: 'answered',
  answers: [answers],
  by: 'ou_test',
  comment: null,
  timedOut: false,
  ...extra,
});

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

describe('classic multiSelect notes fail-closed custom guard', () => {
  it('refuses custom paste or submit when classic notes are open on Other but Other is unchecked', () => {
    const base = parseFixture('traex-0.214.1-multiselect-other-notes-160x50.txt');
    const uncheckedOther: TraexQuestionPage = {
      ...base,
      options: base.options.map(option => ({ ...option, checked: false })),
    };

    expect(nextTraexQuestionStep({ ...uncheckedOther, notesText: '' }, { kind: 'custom', text: 'Audit log' }))
      .toEqual({ kind: 'fail', reason: 'the selected options do not match the answer' });
    expect(nextTraexQuestionStep({ ...uncheckedOther, notesText: 'Audit log' }, { kind: 'custom', text: 'Audit log' }))
      .toEqual({ kind: 'fail', reason: 'the selected options do not match the answer' });
  });

  it('allows paste and submit when classic multiSelect notes are open on a checked Other row', () => {
    const base = parseFixture('traex-0.214.1-multiselect-other-notes-160x50.txt');
    const onlyOtherChecked: TraexQuestionPage = {
      ...base,
      options: base.options.map(option => ({ ...option, checked: option.other })),
    };

    expect(nextTraexQuestionStep({ ...onlyOtherChecked, notesText: '' }, { kind: 'custom', text: 'Audit log' }))
      .toEqual({ kind: 'paste', text: 'Audit log' });
    expect(nextTraexQuestionStep({ ...onlyOtherChecked, notesText: 'Audit log' }, { kind: 'custom', text: 'Audit log' }))
      .toEqual({ kind: 'key', key: 'Enter', final: true });
  });
});

describe('sanitizeTraexQuestionNote idempotency, surrogate safety, and Unicode control stripping', () => {
  it('returns an empty string for non-string inputs', () => {
    expect(sanitizeTraexQuestionNote(undefined as unknown as string)).toBe('');
    expect(sanitizeTraexQuestionNote(null as unknown as string)).toBe('');
    expect(sanitizeTraexQuestionNote(123 as unknown as string)).toBe('');
  });

  it('stays strictly idempotent across the 1000-char boundary and passes step allow-list', () => {
    const boundarySpace = `${'a'.repeat(TRAEX_QUESTION_CUSTOM_MAX_LENGTH - 1)} b`;
    const sanitized = sanitizeTraexQuestionNote(boundarySpace);
    expect(sanitized).toBe('a'.repeat(TRAEX_QUESTION_CUSTOM_MAX_LENGTH - 1));
    expect(sanitizeTraexQuestionNote(sanitized)).toBe(sanitized);

    const notesEmpty = parseFixture('traex-0.214.1-single-notes-empty-160x50.txt');
    expect(traexQuestionStepAllowed(notesEmpty, { kind: 'paste', text: sanitized })).toBe(true);
  });

  it('does not split UTF-16 surrogate pairs at the truncation boundary and strips lone surrogates', () => {
    const emojiAtEdge = `${'a'.repeat(TRAEX_QUESTION_CUSTOM_MAX_LENGTH - 1)}😀`;
    const truncated = sanitizeTraexQuestionNote(emojiAtEdge);
    expect(truncated).toBe('a'.repeat(TRAEX_QUESTION_CUSTOM_MAX_LENGTH - 1));
    expect(hasLoneSurrogate(truncated)).toBe(false);
    expect(sanitizeTraexQuestionNote(truncated)).toBe(truncated);

    const spaceBeforeEmoji = `${'a'.repeat(TRAEX_QUESTION_CUSTOM_MAX_LENGTH - 2)} 😀`;
    const trimmedEdge = sanitizeTraexQuestionNote(spaceBeforeEmoji);
    expect(trimmedEdge).toBe('a'.repeat(TRAEX_QUESTION_CUSTOM_MAX_LENGTH - 2));
    expect(hasLoneSurrogate(trimmedEdge)).toBe(false);
    expect(sanitizeTraexQuestionNote(trimmedEdge)).toBe(trimmedEdge);

    const withLoneSurrogates = 'ok \uD800 mid \uDC00 🚀 end';
    const cleaned = sanitizeTraexQuestionNote(withLoneSurrogates);
    expect(cleaned).toBe('ok mid 🚀 end');
    expect(hasLoneSurrogate(cleaned)).toBe(false);
    expect(sanitizeTraexQuestionNote(cleaned)).toBe(cleaned);
  });

  it('folds Unicode line/paragraph separators and strips BiDi override control characters', () => {
    const input = 'line1\u2028line2\u2029\u202Esecret\u202C\u2066tag\u2069\u200E\u200F\u061Cok';
    const sanitized = sanitizeTraexQuestionNote(input);
    expect(sanitized).toBe('line1 line2 secrettagok');
    expect(sanitizeTraexQuestionNote(sanitized)).toBe(sanitized);
  });
});

describe('placeholder collision and control-only note fail-closed guards', () => {
  it('rejects classic notes placeholders for 0.214 custom answers and 0.214/0.219 option notes', () => {
    const single214 = parseFixture('traex-0.214.1-single-160x50.txt');
    const single219 = parseFixture('traex-0.219.0-single-160x50.txt');
    const notes219 = parseFixture('traex-0.219.0-notes-open-160x50.txt');

    for (const placeholder of ['Add notes', 'Select an option to add notes']) {
      expect(typeof traexQuestionAnswerFromAsk(single214, answered([], { customAnswers: [placeholder] }))).toBe('string');
      expect(typeof traexQuestionAnswerFromAsk(notes219, answered([], { customAnswers: [placeholder] }))).toBe('string');
      expect(typeof traexQuestionAnswerFromAsk(single214, answered(['1'], { notes: [placeholder] }))).toBe('string');
      expect(typeof traexQuestionAnswerFromAsk(single219, answered(['1'], { notes: [placeholder] }))).toBe('string');
    }
    // On a closed 0.219 page custom answers enter the inline editor, where "Add notes" is not the placeholder.
    expect(traexQuestionAnswerFromAsk(single219, answered([], { customAnswers: ['Add notes'] })))
      .toEqual({ kind: 'custom', text: 'Add notes' });
  });

  it('rejects control-only notes instead of silently submitting a bare option', () => {
    const single214 = parseFixture('traex-0.214.1-single-160x50.txt');
    expect(traexQuestionAnswerFromAsk(single214, answered(['2'], { notes: ['\x1b\x07'] }))).toBe('empty note');
    expect(traexQuestionAnswerFromAsk(single214, answered(['2'], { notes: ['\u202e\u200e'] }))).toBe('empty note');
    // Whitespace-only notes still represent no note.
    expect(traexQuestionAnswerFromAsk(single214, answered(['2'], { notes: ['   '] })))
      .toEqual({ kind: 'options', numbers: [2] });
  });

  it('enforces placeholder and sanitization defence in depth in nextTraexQuestionStep and traexQuestionStepAllowed', () => {
    const single214 = parseFixture('traex-0.214.1-single-160x50.txt');
    const notes214 = parseFixture('traex-0.214.1-single-notes-empty-160x50.txt');
    const inline219 = parseFixture('traex-0.219.0-single-other-inline-160x50.txt');
    const asyncChoice = parseFixture('traex-0.216.0-async-choice.txt');
    const asyncText = parseFixture('traex-0.216.0-async-text.txt');

    expect(nextTraexQuestionStep(single214, { kind: 'custom', text: 'Add notes' }).kind).toBe('fail');
    expect(nextTraexQuestionStep(single214, { kind: 'custom', text: 'Select an option to add notes' }).kind).toBe('fail');
    expect(nextTraexQuestionStep(single214, { kind: 'custom', text: 'bad\x1btext' }).kind).toBe('fail');
    expect(nextTraexQuestionStep(single214, { kind: 'options', numbers: [1], note: 'Add notes' }).kind).toBe('fail');
    expect(nextTraexQuestionStep(single214, { kind: 'options', numbers: [1], note: 'Select an option to add notes' }).kind).toBe('fail');
    expect(nextTraexQuestionStep(single214, { kind: 'options', numbers: [1], note: 'bad\ntext' }).kind).toBe('fail');
    expect(nextTraexQuestionStep(inline219, { kind: 'custom', text: 'Type your answer' }, { inlineOwned: true }).kind).toBe('fail');
    expect(nextTraexQuestionStep(asyncChoice, { kind: 'custom', text: 'Other' }).kind).toBe('fail');
    expect(nextTraexQuestionStep(asyncText, { kind: 'custom', text: 'Type your answer' }).kind).toBe('fail');

    expect(traexQuestionStepAllowed(notes214, { kind: 'paste', text: 'Add notes' })).toBe(false);
    expect(traexQuestionStepAllowed(notes214, { kind: 'paste', text: 'Select an option to add notes' })).toBe(false);
    expect(traexQuestionStepAllowed(inline219, { kind: 'paste', text: 'Type your answer' })).toBe(false);
    expect(traexQuestionStepAllowed(inline219, { kind: 'paste', text: 'Type your answer (optional)' })).toBe(false);
    expect(traexQuestionStepAllowed({ ...asyncChoice, highlighted: 3, notesOpen: true, notesText: '' }, { kind: 'paste', text: 'Other' })).toBe(false);
    expect(traexQuestionStepAllowed(asyncText, { kind: 'paste', text: 'Type your answer' })).toBe(false);
  });
});

describe('option bounds validation and destructive Tab defence in depth', () => {
  it('rejects out-of-range, negative, fractional, duplicate, or Other option numbers across modes', () => {
    const multi = parseFixture('traex-0.214.1-multi-q2-multiselect-160x50.txt');
    const single = parseFixture('traex-0.214.1-single-160x50.txt');
    const singleNotes = parseFixture('traex-0.214.1-single-notes-empty-160x50.txt');
    const asyncChoice = parseFixture('traex-0.216.0-async-choice.txt');

    for (const bad of [[99], [1, 99], [1, 1], [-1], [0], [1.5], [4]]) {
      expect(nextTraexQuestionStep(multi, { kind: 'options', numbers: bad }), `multi ${bad}`)
        .toEqual({ kind: 'fail', reason: 'invalid option' });
      expect(nextTraexQuestionStep(multi, { kind: 'options', numbers: bad, note: 'valid note' }), `multi+note ${bad}`)
        .toEqual({ kind: 'fail', reason: 'invalid option' });
    }

    for (const bad of [[-1], [0], [1.5], [1, 2], [4], [99]]) {
      expect(nextTraexQuestionStep(single, { kind: 'options', numbers: bad }), `single ${bad}`)
        .toEqual({ kind: 'fail', reason: 'invalid option' });
      expect(nextTraexQuestionStep(singleNotes, { kind: 'options', numbers: bad, note: 'valid note' }), `singleNotes ${bad}`)
        .toEqual({ kind: 'fail', reason: 'invalid option' });
    }

    for (const bad of [[-1], [0], [1.5], [1, 2], [3], [99]]) {
      expect(nextTraexQuestionStep(asyncChoice, { kind: 'options', numbers: bad }), `async ${bad}`)
        .toEqual({ kind: 'fail', reason: 'invalid option' });
    }

    const emptyPage: TraexQuestionPage = { ...single, options: [] };
    expect(nextTraexQuestionStep(emptyPage, { kind: 'options', numbers: [1] }).kind).toBe('fail');
    expect(traexQuestionStepAllowed(emptyPage, { kind: 'key', key: '1', final: true })).toBe(false);
  });

  it('blocks Tab in traexQuestionStepAllowed when the 0.219 inline Other editor holds text or is unreadable', () => {
    const inlineEmpty = parseFixture('traex-0.219.0-single-other-inline-160x50.txt');
    const inlineTyped = parseFixture('traex-0.219.0-single-other-typed-160x50.txt');
    const tabStep = { kind: 'key' as const, key: 'Tab', final: false };

    expect(traexQuestionStepAllowed(inlineEmpty, tabStep)).toBe(true);
    expect(traexQuestionStepAllowed(inlineTyped, tabStep)).toBe(false);
    expect(traexQuestionStepAllowed({ ...inlineEmpty, notesText: undefined }, tabStep)).toBe(false);
  });
});

describe('traexQuestionState distinction and stepOpensInlineOther preconditions', () => {
  it('distinguishes classic notesOpen state from 0.219 inline Other editor state at the same position', () => {
    const inlineEmpty = parseFixture('traex-0.219.0-single-other-inline-160x50.txt');
    const classicNotesEmpty: TraexQuestionPage = {
      ...inlineEmpty,
      otherInline: undefined,
    };
    expect(traexQuestionState(inlineEmpty)).not.toBe(traexQuestionState(classicNotesEmpty));
  });

  it('refuses inline ownership attribution for notesOpen, otherInline, async, or malformed pages', () => {
    const notes219 = parseFixture('traex-0.219.0-notes-open-160x50.txt');
    const inline219 = parseFixture('traex-0.219.0-single-other-inline-160x50.txt');
    const closed219 = parseFixture('traex-0.219.0-single-160x50.txt');
    const asyncChoice = parseFixture('traex-0.216.0-async-choice.txt');

    expect(stepOpensInlineOther({ kind: 'key', key: 'Tab', final: false }, { ...notes219, highlighted: 3 })).toBe(false);
    expect(stepOpensInlineOther({ kind: 'key', key: 'Up', final: false }, notes219)).toBe(false);
    expect(stepOpensInlineOther({ kind: 'key', key: 'Tab', final: false }, inline219)).toBe(false);
    expect(stepOpensInlineOther({ kind: 'key', key: 'Up', final: false }, asyncChoice)).toBe(false);
    expect(stepOpensInlineOther({ kind: 'key', key: '3', final: false }, asyncChoice)).toBe(false);
    expect(stepOpensInlineOther({ kind: 'key', key: 'Down', final: false }, { ...closed219, highlighted: 0 })).toBe(false);
    expect(stepOpensInlineOther({ kind: 'key', key: 'Up', final: false }, { ...closed219, highlighted: 99 })).toBe(false);
    expect(stepOpensInlineOther({ kind: 'key', key: '1', final: false }, { ...closed219, options: [closed219.options[2]!] })).toBe(false);
    expect(stepOpensInlineOther(
      { kind: 'key', key: '3', final: false },
      { ...closed219, options: closed219.options.map(option => ({ ...option, other: false })) },
    )).toBe(false);
  });
});

describe('parser bounds and bottom-anchored pending async detection', () => {
  it('rejects malformed async option pages with fewer than 2 options or leading-space option text', () => {
    const singleNumberedAsync = [
      '────────────────────────────────────────',
      '',
      '  Pick probe label',
      '',
      '  › 1. Alpha',
      '',
      '  enter submit  |  ctrl+] skip  |  alt/⌥+↓ main prompt',
    ].join('\n');
    expect(parseTraexQuestionPage(singleNumberedAsync)).toBeUndefined();

    const leadingSpaceOption = [
      '────────────────────────────────────────',
      '',
      '  Pick probe label',
      '',
      '  › 1. Alpha',
      '    2.  Other',
      '',
      '  enter submit  |  ctrl+] skip  |  alt/⌥+↓ main prompt',
    ].join('\n');
    expect(parseTraexQuestionPage(leadingSpaceOption)).toBeUndefined();

    const leadingSpaceSingleRow = [
      '────────────────────────────────────────',
      '',
      '  Pick probe label',
      '',
      '  › 1.  Alpha',
      '',
      '  enter submit  |  ctrl+] skip  |  alt/⌥+↓ main prompt',
    ].join('\n');
    expect(parseTraexQuestionPage(leadingSpaceSingleRow)).toBeUndefined();
  });

  it('rejects out-of-bounds unanswered counts, inverted index/total, and promptless loose pages', () => {
    const single = fixture('traex-0.214.1-single-160x50.txt');
    const multi = fixture('traex-0.214.1-multi-q1-160x50.txt');

    for (const badHeader of [
      'Question 1/3 (0 unanswered)',
      'Question 1/3 (99 unanswered)',
      'Question 1/3 (999999999999999999999999999999 unanswered)',
      'Question 3/1 (1 unanswered)',
    ]) {
      const mutated = multi.replace('Question 1/3 (3 unanswered)', badHeader);
      expect(parseTraexQuestionPage(mutated), badHeader).toBeUndefined();
      expect(traexQuestionFlowVisible(mutated), badHeader).toBe(false);
    }

    const promptless = single.replace('  Which database should the new service use?\n', '');
    expect(parseTraexQuestionPage(promptless)).toBeUndefined();
    expect(traexQuestionFlowVisible(promptless)).toBe(false);
  });

  it('reads the bottom-most pending async count and returns undefined while a question page is open', () => {
    const scrollbackWithNewerPending = [
      '  ? 5 questions',
      '    shift+← to answer',
      '❯ old prompt line',
      'some later output',
      '  ? 1 question',
      '    shift+← to answer',
      '❯ ',
      '  model · Context 90% left',
    ].join('\n');
    expect(traexPendingAsyncQuestionCount(scrollbackWithNewerPending)).toBe(1);

    const openQuestionWithOldBanner = [
      '  ? 2 questions',
      '    shift+← to answer',
      '❯ old prompt',
      fixture('traex-0.216.0-async-choice.txt'),
    ].join('\n');
    expect(traexPendingAsyncQuestionCount(openQuestionWithOldBanner)).toBeUndefined();

    const openSyncWithOldBanner = [
      '  ? 2 questions',
      '    shift+← to answer',
      '❯ old prompt',
      fixture('traex-0.214.1-single-160x50.txt'),
    ].join('\n');
    expect(traexPendingAsyncQuestionCount(openSyncWithOldBanner)).toBeUndefined();
  });
});
