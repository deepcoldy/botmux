import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {} }));

import { getBot, registerBot } from '../src/bot-registry.js';
import { buildRelayPickerCard, buildSessionTagCard, buildTurnFailedCard } from '../src/im/lark/card-builder.js';
import { convertVegaLiteFence } from '../src/im/lark/vega-lite-chart.js';
import {
  insertCardElements, patchCardStreamElement, replaceCardElement, replyMessage,
  sendEphemeralCard, sendMessage, sendUserMessage, updateCardJson,
  updateCardStreamElementContent, updateCardStreamingSettings,
  updateInteractiveCardByToken, updateMessage,
} from '../src/im/lark/client.js';

let nextApp = 0;
function capture(muted = true) {
  const app = 'mention-policy-' + nextApp++;
  registerBot({ larkAppId: app, larkAppSecret: 'fixture', cliId: 'codex' });
  vi.stubEnv('BOTMUX_LARK_MENTION_POLICY', muted ? 'none' : 'allow');
  vi.stubEnv('BOTMUX_LARK_MENTION_APP_ID', app);
  const writes: any[] = [];
  const write = async (input: any) => {
    writes.push(input);
    return { code: 0, data: { message_id: 'om_fixture' } };
  };
  getBot(app).client = {
    im: { v1: { message: { create: write, reply: write, patch: write } } },
    cardkit: { v1: { card: { update: write, settings: write },
      cardElement: { content: write, patch: write, create: write, update: write } } },
    request: write,
  } as any;
  return { app, writes };
}
const text = '<at user_id="ou_owner">Owner</at> PREDEPLOY_RESULT_OK <at id=all></at>';
const card = () => ({ schema: '2.0', body: { elements: [
  { tag: 'markdown', content: text },
  { tag: 'button', text: { tag: 'plain_text', content: 'Retry' },
    value: { action: 'retry', owner_open_id: 'ou_owner', turn_id: 'fixture' } },
] } });
function hasRenderedMention(value: any): boolean {
  if (typeof value === 'string') return /<at(?:\s|>)/iu.test(value);
  if (Array.isArray(value)) return value.some(hasRenderedMention);
  if (!value || typeof value !== 'object') return false;
  return value.tag === 'at' || value.tag === 'at_all'
    || Object.entries(value).some(([key, child]) => !(key === 'value' && value.tag === 'button') && hasRenderedMention(child));
}
afterEach(() => vi.unstubAllEnvs());

describe('Lark mention suppression at the provider write boundary', () => {
  it('blocks rewritten group deliveries before claiming a write and sends the exact approved body', async () => {
    const { app, writes } = capture();
    const beforeWrite = vi.fn(async () => undefined);
    const options = { beforeWrite, singleAttempt: true, requireExactText: true };
    await expect(sendMessage(app, 'oc_test', text, 'text', undefined, undefined, options)).rejects.toThrow('approved_text_changed');
    expect(beforeWrite).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
    const approved = '包已下，开始分析。\n  请回复进度。';
    await sendMessage(app, 'oc_test', approved, 'text', undefined, undefined, options);
    expect(beforeWrite).toHaveBeenCalledOnce();
    expect(writes).toHaveLength(1);
    expect(writes[0].data).toMatchObject({ receive_id: 'oc_test', msg_type: 'text', content: JSON.stringify({ text: approved }) });
  });

  it('rejects a rewritten approval before dispatch but delivers unchanged text to the exact topic', async () => {
    const { app, writes } = capture();
    const beforeWrite = vi.fn(async () => undefined);
    const options = { beforeWrite, singleAttempt: true, requireExactText: true };
    await expect(replyMessage(app, 'om_source', text, 'text', true, undefined, undefined, options))
      .rejects.toThrow('approved_text_changed');
    expect(beforeWrite).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
    const approved = '决定：周五上线。\n  明早复查。';
    await replyMessage(app, 'om_source', approved, 'text', true, undefined, undefined, options);
    expect(beforeWrite).toHaveBeenCalledOnce();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ path: { message_id: 'om_source' }, data: {
      reply_in_thread: true, msg_type: 'text', content: JSON.stringify({ text: approved }),
    } });
  });

  it.each(['send', 'reply', 'dm', 'ephemeral', 'patch', 'callback', 'cardkit'] as const)(
    '%s suppresses card mentions while keeping the result and retry identity', async surface => {
      const { app, writes } = capture();
      const body = card(), raw = JSON.stringify(body);
      if (surface === 'send') await sendMessage(app, 'oc_test', raw, 'interactive');
      if (surface === 'reply') await replyMessage(app, 'om_root', raw, 'interactive', true);
      if (surface === 'dm') await sendUserMessage(app, 'ou_owner', raw, 'interactive');
      if (surface === 'ephemeral') await sendEphemeralCard(app, 'oc_test', 'ou_owner', raw);
      if (surface === 'patch') await updateMessage(app, 'om_result', raw);
      if (surface === 'callback') await updateInteractiveCardByToken(app, 'fixture-token', body);
      if (surface === 'cardkit') await updateCardJson(app, 'card', 'om_result', raw, 1, 'uuid');
      expect(writes).toHaveLength(1);
      const data = writes[0].data;
      const wire = data.card ? typeof data.card.data === 'string' ? JSON.parse(data.card.data) : data.card
        : JSON.parse(data.content);
      expect(hasRenderedMention(wire)).toBe(false);
      expect(JSON.stringify(wire)).toContain('PREDEPLOY_RESULT_OK');
      expect(wire.body.elements[1].value).toMatchObject(body.body.elements[1].value!);
    },
  );

  it('suppresses text and rich-post mentions without changing the recipient or task output', async () => {
    const { app, writes } = capture();
    await sendMessage(app, 'oc_test', text);
    const post = { zh_cn: { content: [[
      { tag: 'at', user_id: 'ou_owner', user_name: 'Owner' },
      { tag: 'text', text: 'PREDEPLOY_RESULT_OK' },
      { tag: 'at', user_id: 'all' },
    ]] } };
    await replyMessage(app, 'om_root', JSON.stringify(post), 'post', true);
    for (const write of writes) {
      expect(hasRenderedMention(JSON.parse(write.data.content))).toBe(false);
      expect(write.data.content).toContain('PREDEPLOY_RESULT_OK');
    }
    expect(writes[0].data.receive_id).toBe('oc_test');
    expect(writes[1].path.message_id).toBe('om_root');
    expect(writes[1].data.reply_in_thread).toBe(true);
  });

  it('keeps a complete labeled at tag as its plain visible label without inert tag markup', async () => {
    const { app, writes } = capture();
    await sendMessage(app, 'oc_test', '<at user_id="ou_owner">Owner Name</at> task done');
    const wireText = JSON.parse(writes[0].data.content).text as string;
    expect(wireText).toBe('Owner Name task done');
    expect(wireText).not.toContain('<at');
    expect(wireText).not.toContain('＜at');
  });

  it('preserves callback payloads of real input controls and JSON-string button values', async () => {
    const { app, writes } = capture();
    const mentionQuery = '<at id=ou_owner>Owner</at>';
    // Real relay picker card: tag:'input' with a Card 2.0 callback behavior whose
    // value carries the same search string as the visible default_value.
    const relay = buildRelayPickerCard([], 'oc_test', 'om_root', 'ou_invoker', undefined,
      { searchQuery: mentionQuery } as never);
    await sendMessage(app, 'oc_test', relay, 'interactive');
    const relayWire = JSON.parse(writes[0].data.content);
    const input = relayWire.body.elements.find((el: any) => el.tag === 'input');
    expect(input).toBeTruthy();
    expect(input.behaviors[0].type).toBe('callback');
    // Machine callback state must survive byte-for-byte ...
    expect(input.behaviors[0].value.search).toBe(mentionQuery);
    // ... while the visible input default value is still mention-neutralized.
    expect(input.default_value).toBe('Owner');

    // A legacy button whose callback value is a JSON-encoded string stays opaque.
    const stringValue = '{"action":"custom","raw":"<at id=ou_owner>Owner</at>"}';
    const stringCard = { schema: '2.0', body: { elements: [
      { tag: 'button', text: { tag: 'plain_text', content: 'Go' }, value: stringValue },
    ] } };
    await sendMessage(app, 'oc_test', JSON.stringify(stringCard), 'interactive');
    const stringWire = JSON.parse(writes[1].data.content);
    expect(stringWire.body.elements[0].value).toBe(stringValue);

    // A callback behavior carrying an array value is likewise not rewritten.
    const arrayCard = { schema: '2.0', body: { elements: [
      { tag: 'input', name: 'q', behaviors: [{ type: 'callback', value: ['<at id=ou_owner>Owner</at>'] }] },
    ] } };
    await sendMessage(app, 'oc_test', JSON.stringify(arrayCard), 'interactive');
    const arrayWire = JSON.parse(writes[2].data.content);
    expect(arrayWire.body.elements[0].behaviors[0].value).toEqual(['<at id=ou_owner>Owner</at>']);
  });

  it('preserves select option identities and selection pointers while cleaning option text', async () => {
    const { app, writes } = capture();
    const identity = '<at id=ou_owner>Owner</at>';
    // Real session-tag card: an at-shaped option value is a legal tag identity
    // (cleanValue only bounds length/charset), and the current selection makes
    // initial_option point at that identity.
    const sessionCard = buildSessionTagCard({
      sessionId: 'sess_fixture',
      nonce: 'nonce_fixture',
      options: { options: [{ text: identity, value: identity }], toggles: [] },
      selection: { path: [identity], toggles: {} },
    });
    await sendMessage(app, 'oc_test', sessionCard, 'interactive');
    const wire = JSON.parse(writes[0].data.content);
    const select = wire.body.elements.find((el: any) => el.tag === 'select_static');
    expect(select).toBeTruthy();
    // The crafted option is options[0] (the clear option is appended last).
    expect(select.options[0].value).toBe(identity);
    expect(select.initial_option).toBe(identity);
    // The rendered option label is still mention-neutralized.
    expect(select.options[0].text.content).toBe('Owner');
    // Callback routing state is untouched as well.
    expect(select.behaviors[0].value.session_id).toBe('sess_fixture');
    // The exact-match the real session-tag handler performs on action.option
    // still succeeds against the card's original option identity.
    expect([{ value: identity }].some(o => o.value === select.options[0].value)).toBe(true);

    // Multi-select (Ask dropdown shape): per-option value and selected_values
    // pointers stay opaque; only the visible label is cleaned.
    const multi = { schema: '2.0', body: { elements: [{
      tag: 'multi_select_static', name: 'pick_0',
      options: [{ text: { tag: 'plain_text', content: identity }, value: identity }],
      selected_values: [identity],
    }] } };
    await sendMessage(app, 'oc_test', JSON.stringify(multi), 'interactive');
    const mw = JSON.parse(writes[1].data.content).body.elements[0];
    expect(mw.options[0].value).toBe(identity);
    expect(mw.selected_values).toEqual([identity]);
    expect(mw.options[0].text.content).toBe('Owner');
  });

  it('preserves chart field references that bind to data row keys while cleaning chart titles', async () => {
    const { app, writes } = capture();
    const field = '<at id=ou_owner>Owner</at>';
    // Real Vega-Lite fence -> native chart. An at-shaped column name is a legal
    // data field key (parseRows only bounds length/charset); the same string is
    // used as the visible chart/axis title.
    const fence = JSON.stringify({
      title: field,
      data: { values: [{ category: 'A', [field]: 7 }] },
      mark: 'bar',
      encoding: {
        x: { field, type: 'quantitative', title: field },
        y: { field: 'category', type: 'nominal', title: 'Category' },
      },
    });
    const converted = convertVegaLiteFence(fence);
    expect(converted.ok).toBe(true);
    const chartElement = (converted as { element: Record<string, unknown> }).element;
    await sendMessage(app, 'oc_test', JSON.stringify({ schema: '2.0', body: { elements: [chartElement] } }), 'interactive');
    const wire = JSON.parse(writes[0].data.content);
    const chartSpec: any = wire.body.elements[0].chart_spec;
    // Machine field references stay byte-identical and still resolve to the
    // untouched data row object keys ...
    expect(chartSpec.xField).toBe(field);
    expect(Object.hasOwn(chartSpec.data.values[0], chartSpec.xField)).toBe(true);
    expect(chartSpec.data.values[0][field]).toBe(7);
    // ... while visible chart and axis titles are mention-neutralized.
    expect(chartSpec.title.text).toBe('Owner');
    const bottomAxisTitle = chartSpec.axes?.find((a: any) => a.orient === 'bottom')?.title?.text;
    expect(bottomAxisTitle).toBe('Owner');
  });

  it('keeps chart data rows as scalar records instead of interpreting them as card nodes', async () => {
    const { app, writes } = capture();
    // Kimi R5 probe A: no <at> anywhere; `tag:'at'` is an ordinary category
    // value and must not be mistaken for a structured at-mention card node.
    const fence = JSON.stringify({
      data: { values: [{ tag: 'at', n: 1 }, { tag: 'text', n: 2 }] },
      mark: 'bar',
      encoding: {
        x: { field: 'tag', type: 'nominal' },
        y: { field: 'n', type: 'quantitative' },
      },
    });
    const converted = convertVegaLiteFence(fence);
    expect(converted.ok).toBe(true);
    await sendMessage(app, 'oc_test',
      JSON.stringify({ schema: '2.0', body: { elements: [(converted as { element: unknown }).element] } }), 'interactive');
    const chartSpec: any = JSON.parse(writes[0].data.content).body.elements[0].chart_spec;
    expect(chartSpec.data.values).toEqual([{ tag: 'at', n: 1 }, { tag: 'text', n: 2 }]);
    // The numeric binding still resolves to the preserved row key.
    expect(chartSpec.yField).toBe('n');
    expect(Object.hasOwn(chartSpec.data.values[0], chartSpec.yField)).toBe(true);
  });

  it('cleans chart data cell values under a column named xField while keeping the root binding', async () => {
    const { app, writes } = capture();
    const atValue = '<at id=ou_owner>Owner</at>';
    // Kimi R5 probe B: a data column literally named `xField` carries a visible
    // at-shaped display value; the chart root binding is the column NAME.
    const fence = JSON.stringify({
      title: 'Chart',
      data: { values: [{ xField: atValue, y: 1 }] },
      mark: 'bar',
      encoding: {
        x: { field: 'xField', type: 'nominal' },
        y: { field: 'y', type: 'quantitative' },
      },
    });
    const converted = convertVegaLiteFence(fence);
    expect(converted.ok).toBe(true);
    await sendMessage(app, 'oc_test',
      JSON.stringify({ schema: '2.0', body: { elements: [(converted as { element: unknown }).element] } }), 'interactive');
    const chartSpec: any = JSON.parse(writes[0].data.content).body.elements[0].chart_spec;
    // Root binding slot names the column key and is preserved ...
    expect(chartSpec.xField).toBe('xField');
    expect(Object.hasOwn(chartSpec.data.values[0], chartSpec.xField)).toBe(true);
    // ... while the same-named data column's display value is cleaned.
    expect(chartSpec.data.values[0].xField).toBe('Owner');
    expect(chartSpec.data.values[0].y).toBe(1);
  });

  it('suppresses the owner mention on an automatically rendered failure card', async () => {
    const { app, writes } = capture();
    const failed = buildTurnFailedCard({ rootId: 'om_root', sessionId: 'fixture', cliId: 'codex',
      cliName: 'Codex', status: 'failed', errorCode: 'fixture_failed', retryOffer: 'none', mentionOpenId: 'ou_owner' });
    expect(hasRenderedMention(JSON.parse(failed))).toBe(true);
    await replyMessage(app, 'om_root', failed, 'interactive', true);
    expect(hasRenderedMention(JSON.parse(writes[0].data.content))).toBe(false);
    expect(writes[0].data.content).toContain('fixture_failed');
  });

  it('keeps incomplete stream tags inert and preserves opaque callback values', async () => {
    const { app, writes } = capture();
    await updateCardStreamElementContent(app, 'card', 'body', 'PREDEPLOY_RESULT_OK <at id=ou_owner', 1, 'uuid');
    expect(hasRenderedMention(writes[0].data.content)).toBe(false);
    const body = card();
    Object.assign(body.body.elements[1].value!, { raw: '<at id=ou_owner></at>' });
    await replyMessage(app, 'om_root', JSON.stringify(body), 'interactive', true);
    const wire = JSON.parse(writes[1].data.content);
    expect(hasRenderedMention(wire)).toBe(false);
    expect(wire.body.elements[1].value.raw).toBe('<at id=ou_owner></at>');
  });

  it('suppresses mentions in rendered table cells named value', async () => {
    const { app, writes } = capture();
    const table = { schema: '2.0', body: { elements: [{ tag: 'table',
      columns: [{ name: 'value', data_type: 'lark_md' }],
      rows: [{ value: '<at id=ou_owner>Owner</at> PREDEPLOY_RESULT_OK' }],
    }] } };
    await sendMessage(app, 'oc_test', JSON.stringify(table), 'interactive');
    const cell = JSON.parse(writes[0].data.content).body.elements[0].rows[0].value;
    expect(hasRenderedMention(cell)).toBe(false);
    expect(cell).toContain('PREDEPLOY_RESULT_OK');
  });

  it('keeps v2 callback behavior payloads opaque while sanitizing button labels', async () => {
    const { app, writes } = capture();
    const payload = { owner_open_id: 'ou_owner', raw: '<at id=ou_owner></at>' };
    const button = { tag: 'button', text: { tag: 'lark_md', content: text },
      behaviors: [{ type: 'callback', value: payload }] };
    await sendMessage(app, 'oc_test', JSON.stringify({ schema: '2.0', body: { elements: [button] } }), 'interactive');
    const wire = JSON.parse(writes[0].data.content).body.elements[0];
    expect(hasRenderedMention(wire.text)).toBe(false);
    expect(wire.behaviors[0].value).toMatchObject(payload);
  });

  it.each(['content', 'patch', 'insert', 'replace', 'summary'] as const)(
    '%s cannot reintroduce mentions during streaming', async surface => {
      const { app, writes } = capture();
      const element = { tag: 'markdown', content: text };
      if (surface === 'content') await updateCardStreamElementContent(app, 'card', 'body', text, 1, 'uuid', 'om_result');
      if (surface === 'patch') await patchCardStreamElement(app, 'card', 'body', element, 1, 'uuid', 'om_result');
      if (surface === 'insert') await insertCardElements(app, 'card', { type: 'append' }, [element], 1, 'uuid', 'om_result');
      if (surface === 'replace') await replaceCardElement(app, 'card', 'body', element, 1, 'uuid', 'om_result');
      if (surface === 'summary') await updateCardStreamingSettings(app, 'card', { messageId: 'om_result',
        streamingMode: false, sequence: 1, uuid: 'uuid', summary: text });
      expect(writes).toHaveLength(1);
      const data = writes[0].data;
      const wire = surface === 'content' ? data.content
        : JSON.parse(data.partial_element ?? data.elements ?? data.element ?? data.settings);
      expect(hasRenderedMention(wire)).toBe(false);
      expect(JSON.stringify(wire)).toContain('PREDEPLOY_RESULT_OK');
      expect(data.sequence).toBe(1);
      expect(data.uuid).toBe('uuid');
    },
  );

  it('preserves ordinary bot mentions and requires an exact application scope', async () => {
    const { app, writes } = capture(false);
    await sendMessage(app, 'oc_test', text);
    expect(JSON.parse(writes[0].data.content).text).toBe(text);
    vi.stubEnv('BOTMUX_LARK_MENTION_POLICY', 'none');
    vi.stubEnv('BOTMUX_LARK_MENTION_APP_ID', 'different-application');
    await sendMessage(app, 'oc_test', text);
    expect(JSON.parse(writes[1].data.content).text).toBe(text);
    vi.stubEnv('BOTMUX_LARK_MENTION_APP_ID', '');
    await sendMessage(app, 'oc_test', text);
    expect(JSON.parse(writes[2].data.content).text).toBe(text);
  });
});
