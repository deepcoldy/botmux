import { describe, expect, it } from 'vitest';

import { parseSessionCommandForTest, sessionStartOutcome } from '../src/cli/session-command.js';

describe('session command parsing', () => {
  it('parses the headless MVP start command', () => {
    expect(parseSessionCommandForTest([
      'start',
      '--headless',
      '--bot',
      'review-bot',
      '--working-dir',
      '/repo',
      '--prompt-file',
      'task.md',
      '--json',
    ])).toMatchObject({
      ok: true,
      kind: 'start',
      headless: true,
      bot: 'review-bot',
      workingDir: '/repo',
      promptFile: 'task.md',
      json: true,
    });
  });

  it('parses publish to a new group or existing chat', () => {
    expect(parseSessionCommandForTest([
      'publish',
      'hl_demo',
      '--create-group',
      '--name',
      '任务名',
      '--json',
    ])).toMatchObject({
      ok: true,
      kind: 'publish',
      session: 'hl_demo',
      createGroup: true,
      name: '任务名',
      json: true,
    });

    expect(parseSessionCommandForTest([
      'publish',
      'hl_demo',
      '--chat-id',
      'oc_xxx',
    ])).toMatchObject({
      ok: true,
      kind: 'publish',
      session: 'hl_demo',
      createGroup: false,
      chatId: 'oc_xxx',
    });
  });

  it('rejects ambiguous or incomplete publish targets', () => {
    expect(parseSessionCommandForTest(['publish', 'hl_demo']).ok).toBe(false);
    expect(parseSessionCommandForTest([
      'publish',
      'hl_demo',
      '--create-group',
      '--chat-id',
      'oc_xxx',
      '--name',
      '任务名',
    ]).ok).toBe(false);
    expect(parseSessionCommandForTest(['publish', 'hl_demo', '--create-group']).ok).toBe(false);
  });

  it('passes lower-level session commands through to headless internals', () => {
    expect(parseSessionCommandForTest([
      'send',
      'hl_demo',
      '--prompt-file',
      'task.md',
      '--wait',
      '--json',
    ])).toMatchObject({
      ok: true,
      kind: 'passthrough',
      headlessSubcommand: 'send',
      args: ['hl_demo', '--prompt-file', 'task.md', '--wait', '--json'],
      json: true,
    });

    expect(parseSessionCommandForTest([
      'bind',
      'hl_demo',
      '--chat-id',
      'oc_xxx',
      '--scope',
      'thread',
    ])).toMatchObject({
      ok: true,
      kind: 'passthrough',
      headlessSubcommand: 'bind',
    });

    expect(parseSessionCommandForTest(['list', '--json'])).toMatchObject({
      ok: true,
      kind: 'passthrough',
      headlessSubcommand: 'list',
      json: true,
    });
  });
});

describe('session start hand-off from headless run --wait', () => {
  const submitted = {
    created: { headlessId: 'hl_1', sessionId: 'sess_1' },
    trigger: { triggerId: 'trg_1' },
  };

  it('keeps the compact shape and exit 1 when the wait times out', () => {
    const outcome = sessionStartOutcome({ status: 1, stdout: JSON.stringify({
      ...submitted, ok: false, result: { ok: false, triggerId: 'trg_1', state: 'running', timedOut: true },
    }) });
    expect(outcome).toMatchObject({ kind: 'compact', code: 1, output: {
      ok: false, sessionId: 'hl_1', triggerId: 'trg_1', state: 'running', result: { timedOut: true },
    } });
  });

  it('passes a non-zero exit without a wait result through unchanged', () => {
    expect(sessionStartOutcome({ status: 1, stdout: JSON.stringify({ ok: false, error: 'no daemon' }) }))
      .toEqual({ kind: 'passthrough', code: 1 });
    expect(sessionStartOutcome({ status: 2, stdout: 'usage: …' })).toEqual({ kind: 'passthrough', code: 2 });
  });

  it('keeps exit 0 for a completed turn and rejects unparseable success output', () => {
    expect(sessionStartOutcome({ status: 0, stdout: JSON.stringify({
      ...submitted, ok: true, result: { ok: true, state: 'completed', output: { content: 'done' } },
    }) })).toMatchObject({ kind: 'compact', code: 0, output: { ok: true, state: 'completed' } });
    expect(sessionStartOutcome({ status: 0, stdout: 'not json' })).toMatchObject({ kind: 'invalid' });
  });
});
