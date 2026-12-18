import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askPersistVersionForQuestions, createAskPersistStore } from '../src/core/ask-persist-store.js';
import { explicitReceiptVersionForInput } from '../src/core/explicit-ask-continuation.js';
import { parseAskLayout } from '../src/core/ask-args.js';
import { parseAskBody } from '../src/core/ask-api.js';
import { _resetForTest, cancelAskForm, registerAsk, registerHostAsk, setAskPersistStore, setCanTalkChecker, setCardDispatcher } from '../src/core/ask-broker.js';
import { isAskResult, type AskQuestion, type CreateAskInput, type PendingAsk } from '../src/core/ask-types.js';
import { handleAskCardAction, renderAskCard } from '../src/im/lark/ask-card.js';
import { countCardElements, ASK_CARD_ELEMENT_LIMIT } from '../src/im/lark/ask-card-look.js';
import { normalizeCardActionData } from '../src/im/lark/card-action-data.js';

const options = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => ({ key: `${prefix}-${i}`, label: `${prefix} ${i}` }));
const questions: AskQuestion[] = [
  { prompt: 'Reviewers', multiSelect: true, options: options('reviewer', 5) },
  { prompt: 'Components', multiSelect: true, options: options('component', 32), defaultSelectedKeys: ['component-0'] },
  { prompt: 'Delivery mode', multiSelect: false, options: options('delivery', 4) },
  { prompt: 'Target', multiSelect: false, options: [], input: { type: 'text', required: true } },
  { prompt: 'Notification mode', multiSelect: false, options: options('notify', 2) },
  { prompt: 'Channel name', multiSelect: false, options: [], input: { type: 'text', required: false } },
];
const base: CreateAskInput = { larkAppId: 'cli_example', sessionId: 'session', chatId: 'oc_example', rootMessageId: null,
  questions, originKind: 'explicit', layout: 'dropdown', timeoutMs: 5000, answererOpenId: 'ou_answerer', allowTextReply: false };
let pending: PendingAsk;
beforeEach(() => {
  vi.useFakeTimers();
  _resetForTest();
  setCanTalkChecker((_app, _chat, id) => ['ou_answerer', 'ou_peer'].includes(id));
  setCardDispatcher({ send: async ask => { pending = ask; return { messageId: 'om_card' }; }, onSettle: () => {} });
});
afterEach(() => { _resetForTest(); vi.useRealTimers(); });

const callback = (name: string, form?: Record<string, unknown>, actor = 'ou_answerer', app = 'cli_example') =>
  handleAskCardAction(normalizeCardActionData({ event: { operator: { open_id: actor },
    action: { name, form_value: form }, context: { open_message_id: 'om_card' } } }), { larkAppId: app });

function readForm() {
  const rendered = renderAskCard(pending);
  expect(rendered.fits).toBe(true);
  const card = JSON.parse(rendered.json);
  expect(card.schema).toBe('2.0');
  expect(countCardElements(card)).toBeLessThanOrEqual(ASK_CARD_ELEMENT_LIMIT);
  const forms = card.body.elements.filter((element: { tag: string }) => element.tag === 'form');
  expect(forms).toHaveLength(1);
  const fields = forms[0].elements;
  const row = fields.at(-1);
  expect(row.flex_mode).toBe('none');
  expect(row.columns.map((column: { weight: number }) => column.weight)).toEqual([1, 1]);
  const [submit, cancel] = row.columns.map((column: { elements: unknown[] }) => column.elements[0]);
  expect(submit.form_action_type).toBe('submit');
  expect(cancel.form_action_type).toBe('submit');
  return { fields, submit, cancel };
}

it('accepts the explicit mixed form in CLI and IPC and rejects incompatible shapes', () => {
  expect(parseAskLayout('dropdown')).toBe('dropdown');
  expect(parseAskBody(base)).toHaveProperty('layout', 'dropdown');
  expect(parseAskBody({ ...base, answererOpenId: undefined, originKind: 'hook' })).toHaveProperty('error');
  expect(parseAskBody({ ...base, questions: [questions[1]] })).toEqual({ error: 'bad_layout' });
  expect(parseAskBody({ ...base, questions: [questions[3]] })).toEqual({ error: 'bad_layout' });
});

it('renders all 32 choices and submits four selections and two inputs atomically', async () => {
  const result = registerAsk(base);
  await vi.advanceTimersByTimeAsync(0);
  const { fields, submit } = readForm();
  expect(fields.filter((element: { tag: string }) => element.tag === 'checker')).toHaveLength(0);
  expect(fields.filter((element: { tag: string }) => element.tag === 'multi_select_static')).toHaveLength(2);
  expect(fields.filter((element: { tag: string }) => element.tag === 'select_static')).toHaveLength(2);
  expect(fields.filter((element: { tag: string }) => element.tag === 'input')).toHaveLength(2);
  const repositories = fields.find((element: { name?: string }) => element.name === 'pick_1');
  expect(repositories.options.map((option: { value: string }) => option.value)).toEqual(options('component', 32).map(option => option.key));
  expect(repositories.selected_values).toEqual(['component-0']);
  const values = { pick_0: ['reviewer-2'], pick_1: ['component-0', 'component-31'], pick_2: 'delivery-3', pick_4: 'notify-1' };
  await expect(callback(submit.name, values)).resolves.toHaveProperty('toast');
  await callback(submit.name, { ...values, q3: 'release -> feature', q5: '📦 Shared channel' });
  await expect(result).resolves.toMatchObject({ kind: 'answered',
    answers: [['reviewer-2'], ['component-0', 'component-31'], ['delivery-3'], [], ['notify-1'], []],
    inputs: [null, null, null, 'release -> feature', null, '📦 Shared channel'] });
});

it('marks every multi-select optional so Feishu does not block Cancel or an empty submit', () => {
  registerAsk(base);
  const card = JSON.parse(renderAskCard(pending).json);
  const multis: Array<Record<string, unknown>> = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === 'object') {
      const el = node as Record<string, unknown>;
      if (el.tag === 'multi_select_static') multis.push(el);
      Object.values(el).forEach(walk);
    }
  };
  walk(card);
  expect(multis.length).toBeGreaterThan(0);
  // Feishu defaults multi_select_static.required to true; that blocks the form
  // submit callback (Cancel included) when a multi is empty. Pin the wire flag.
  for (const multi of multis) expect(multi.required).toBe(false);
});

it('accepts a legal submit that leaves every multi-select empty', async () => {
  const result = registerAsk(base);
  await vi.advanceTimersByTimeAsync(0);
  const { submit } = readForm();
  // Both multis left empty; single choices and the required text input complete.
  const values = { pick_0: [], pick_1: [], pick_2: 'delivery-0', pick_4: 'notify-0', q3: 'only target' };
  await callback(submit.name, values);
  await expect(result).resolves.toMatchObject({ kind: 'answered',
    answers: [[], [], ['delivery-0'], [], ['notify-0'], []],
    inputs: [null, null, null, 'only target', null, null] });
});

it('checks the operator, nonce and app before settling cancellation and ignores later submissions', async () => {
  const result = registerAsk(base);
  await vi.advanceTimersByTimeAsync(0);
  const { fields, submit, cancel } = readForm();
  expect(fields.find((element: { name?: string }) => element.name === 'q3').required).toBe(false);
  await expect(callback(cancel.name, {}, 'ou_peer')).resolves.toHaveProperty('toast');
  await expect(callback(cancel.name.replace(/_[a-f0-9]{8}$/, '_zzzzzzzz'), {})).resolves.toBeUndefined();
  await expect(callback(cancel.name.replace(/_([a-f0-9])([a-f0-9]{7})$/, (_match: string, digit: string, tail: string) => `_${digit === '0' ? '1' : '0'}${tail}`), {})).resolves.toHaveProperty('toast');
  await expect(callback(cancel.name, {}, 'ou_answerer', 'cli_other')).resolves.toHaveProperty('toast');
  const settled = await callback(cancel.name, {});
  expect(settled).toMatchObject({ header: { template: 'grey' } });
  expect(await result).toMatchObject({ kind: 'invalidated', failureCode: 'user_cancelled', selected: null });
  expect(isAskResult(await result, questions.length)).toBe(true);
  await expect(callback(submit.name, { pick_2: 'delivery-0' })).resolves.toHaveProperty('toast');
});

it('rejects a dropdown-shaped cancel on a non-dropdown ask at both boundaries', async () => {
  const result = registerAsk({ ...base, layout: undefined });
  await vi.advanceTimersByTimeAsync(0);
  expect(pending.layout).toBeUndefined();
  // Broker authority boundary: cancel is only defined for dropdown forms.
  expect(cancelAskForm({ askId: pending.askId, nonce: pending.nonce, by: 'ou_answerer' })).toBe('stale');
  // IM boundary: a forged/encoded afc name targeting a plain card is a stale toast.
  const forgedName = `afc_${pending.askId.replaceAll('-', '')}_${pending.nonce}`;
  await expect(callback(forgedName, {})).resolves.toHaveProperty('toast');
  // The plain ask is still live and has not settled.
  let settled = false;
  void result.then(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(false);
});

it('does not replace a deadline result with a late cancel', async () => {
  const result = registerAsk(base);
  await vi.advanceTimersByTimeAsync(0);
  const { cancel } = readForm();
  await vi.advanceTimersByTimeAsync(base.timeoutMs);
  await expect(callback(cancel.name, {})).resolves.toHaveProperty('toast');
  await expect(result).resolves.toMatchObject({ kind: 'timedOut', timedOut: true });
});


it('retains the pending form until a human cancellation is durably recorded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dropdown-ask-persist-'));
  const live = join(dir, 'store');
  const backup = join(dir, 'backup');
  const store = createAskPersistStore(live);
  setAskPersistStore(store);
  try {
    const result = registerHostAsk({ ...base, originKind: 'host_explicit', requestId: 'dropdown-request' });
    await vi.advanceTimersByTimeAsync(0);
    const { cancel } = readForm();
    expect(store.list()[0]?.answeredResult).toBeUndefined();
    renameSync(live, backup);
    writeFileSync(live, 'block writes');
    await expect(callback(cancel.name, {})).rejects.toThrow();
    rmSync(live);
    renameSync(backup, live);
    expect(store.list()[0]?.answeredResult).toBeUndefined();
    await expect(callback(cancel.name, {})).resolves.toHaveProperty('header');
    await expect(result).resolves.toMatchObject({ kind: 'invalidated', failureCode: 'user_cancelled' });
    const reopened = createAskPersistStore(live).list()[0];
    expect(reopened?.answeredResult).toMatchObject({ kind: 'invalidated', failureCode: 'user_cancelled' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('uses distinct durable schemas for controls older builds cannot handle', () => {
  const priorShell = { ...base, layout: undefined, title: 'Verification' };
  expect(askPersistVersionForQuestions(questions, base)).toBeGreaterThan(askPersistVersionForQuestions(questions, priorShell));
  expect(explicitReceiptVersionForInput(base)).toBeGreaterThan(explicitReceiptVersionForInput(priorShell));
});
