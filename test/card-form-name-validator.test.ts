import { describe, expect, it } from 'vitest';
import {
  CARD_FORM_INTERACTIVE_TAGS,
  findCardFormNameIssue,
} from './helpers/card-form-name-validator.js';

describe('Card form component name invariant (Feishu 200530)', () => {
  const form = (elements: unknown[], name = 'form_a') => ({ tag: 'form', name, elements });
  const card = (elements: unknown[]) => ({ schema: '2.0', body: { elements } });
  const layout = (tag: string, children: unknown[]) => ({
    tag, ...(tag === 'column_set'
      ? { columns: [{ tag: 'column', elements: children }] }
      : { elements: children }),
  });

  it('accepts named controls nested through column_set/column and panels', () => {
    const issue = findCardFormNameIssue(card([form([
      { tag: 'input', name: 'note' },
      { tag: 'select_static', name: 'choice', options: [] },
      layout('column_set', [
        { tag: 'button', name: 'submit', form_action_type: 'submit' },
        { tag: 'button', name: 'cancel', behaviors: [{ type: 'callback', value: { action: 'x' } }] },
      ]),
      layout('collapsible_panel', [{ tag: 'checker', name: 'opt_0_0' }]),
    ])]));
    expect(issue).toBeNull();
  });

  it('requires a non-empty string name on the form container itself', () => {
    expect(findCardFormNameIssue(card([form([{ tag: 'input', name: 'x' }], '')])))
      .toMatch(/form container requires/);
    expect(findCardFormNameIssue(card([form([{ tag: 'input', name: 'x' }], '   ')])))
      .toMatch(/form container requires/);
    expect(findCardFormNameIssue(card([{ tag: 'form', elements: [] }])))
      .toMatch(/form container requires/);
    expect(findCardFormNameIssue(card([{ tag: 'form', name: 42, elements: [] }])))
      .toMatch(/form container requires/);
  });

  it.each([...CARD_FORM_INTERACTIVE_TAGS])(
    'requires a non-empty name on every %s inside a form',
    tag => {
      expect(findCardFormNameIssue(card([form([{ tag }])])), `${tag} missing name`)
        .toMatch(/requires a non-empty string name/);
      expect(findCardFormNameIssue(card([form([{ tag, name: '' }])])), `${tag} empty name`)
        .toMatch(/requires a non-empty string name/);
      expect(findCardFormNameIssue(card([form([{ tag, name: '   ' }])])), `${tag} blank name`)
        .toMatch(/requires a non-empty string name/);
      expect(findCardFormNameIssue(card([form([{ tag, name: 7 }])])), `${tag} non-string name`)
        .toMatch(/requires a non-empty string name/);
    },
  );

  it('finds unnamed buttons nested at arbitrary layout depth and reports the path', () => {
    const issue = findCardFormNameIssue(card([form([
      layout('column_set', [layout('column_set', [{ tag: 'button', form_action_type: 'submit' }])]),
    ])]));
    expect(issue).toMatch(/\.name: button inside a form/);
    expect(issue).toContain('elements[0]');
  });

  it('flags duplicate names within one form', () => {
    const issue = findCardFormNameIssue(card([form([
      { tag: 'input', name: 'same' },
      { tag: 'select_static', name: 'same' },
    ])]));
    expect(issue).toMatch(/duplicate form component name "same"/);
  });

  it('flags duplicate names across different forms on the same card', () => {
    const issue = findCardFormNameIssue(card([
      form([{ tag: 'input', name: 'field' }], 'form_one'),
      form([{ tag: 'button', name: 'field', form_action_type: 'submit' }], 'form_two'),
    ]));
    expect(issue).toMatch(/duplicate form component name "field"/);
  });

  it('flags duplicate form container names and cross-kind collisions', () => {
    expect(findCardFormNameIssue(card([
      form([{ tag: 'input', name: 'x' }], 'dup'),
      form([{ tag: 'input', name: 'y' }], 'dup'),
    ]))).toMatch(/duplicate form name "dup"/);
    expect(findCardFormNameIssue(card([
      form([{ tag: 'input', name: 'form_a' }], 'form_a'),
    ]))).toMatch(/duplicate (form|form component) name "form_a"/);
  });

  it('does not require names on layout and display nodes', () => {
    const issue = findCardFormNameIssue(card([form([
      { tag: 'markdown', content: 'hint' },
      { tag: 'hr' },
      { tag: 'div', text: { tag: 'plain_text', content: 'label' } },
      layout('column_set', [{ tag: 'markdown', content: 'x' }]),
      {
        tag: 'interactive_container',
        behaviors: [{ type: 'callback', value: { action: 'cancel' } }],
        elements: [{ tag: 'div', text: { tag: 'plain_text', content: '取消' } }],
      },
    ])]));
    expect(issue).toBeNull();
  });

  it('ignores name keys inside callback value payloads and chart data', () => {
    const issue = findCardFormNameIssue(card([form([
      {
        tag: 'button', name: 'submit', form_action_type: 'submit',
        behaviors: [{ type: 'callback', value: { action: 'x', name: 'payload-only' } }],
      },
      { tag: 'chart', chart_spec: { name: 'chart-name', nested: { tag: 'button' } } },
    ])]));
    expect(issue).toBeNull();
  });

  it('does not apply the form invariant to components outside form subtrees', () => {
    const issue = findCardFormNameIssue(card([
      { tag: 'button', behaviors: [{ type: 'callback', value: { action: 'x' } }] },
      { tag: 'input' },
      { tag: 'select_static', options: [] },
    ]));
    expect(issue).toBeNull();
  });

  it('walks legacy v1 action wrappers inside forms', () => {
    const issue = findCardFormNameIssue(card([{
      tag: 'form', name: 'f', elements: [
        { tag: 'action', actions: [{ tag: 'button', action_type: 'form_submit', value: { action: 'x' } }] },
      ],
    }]));
    expect(issue).toMatch(/button inside a form requires/);
  });
});
